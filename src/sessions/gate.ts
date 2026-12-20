/**
 * The pause gate of a Session.
 *
 * Every Agent of a Session asks its gate to pass before each model request
 * (the `beforeRequest` hook of the `AgentRuntime`). While the Session is
 * paused, that wait holds: no new model request starts. Resuming lets every
 * waiting Agent through; aborting or closing the Factory wakes the waiters so
 * they stop instead of hanging.
 *
 * A request that was already in flight when the Operator paused is not
 * interrupted: it finishes, and only the next one waits.
 */

/** Why the gate stopped letting requests through. */
type Stop = "aborted" | "closed";

export class SessionGate {
  #paused: boolean;
  #stopped: Stop | null = null;
  #waiters = new Set<() => void>();

  constructor(paused = false) {
    this.#paused = paused;
  }

  /** True while new model requests are held back. */
  get paused(): boolean {
    return this.#paused;
  }

  /** Hold every new model request of the Session. */
  pause(): void {
    this.#paused = true;
  }

  /** Let the waiting requests through and stop holding new ones. */
  resume(): void {
    this.#paused = false;
    this.#wake();
  }

  /** The Session was aborted: release the waiters, they will not make a request. */
  abort(): void {
    this.#stopped = "aborted";
    this.#wake();
  }

  /** The Factory is shutting down: release the waiters without failing the Session. */
  close(): void {
    this.#stopped = "closed";
    this.#wake();
  }

  /**
   * Wait until a model request may be made, then return. Throws when the
   * Session was aborted or closed, or when the request itself was aborted, so
   * that no request is made.
   */
  async pass(signal: AbortSignal): Promise<void> {
    for (;;) {
      if (this.#stopped !== null) throw new Error(`the Session was ${this.#stopped}`);
      if (signal.aborted) throw new Error("the model request was aborted");
      if (!this.#paused) return;
      await this.#waitForChange(signal);
    }
  }

  /** Resolves on resume, abort, close or when the request's own signal aborts. */
  #waitForChange(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.#waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      this.#waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) waiter();
  }
}
