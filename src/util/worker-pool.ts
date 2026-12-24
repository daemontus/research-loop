/**
 * A few worker threads that run named functions of one module, so long
 * synchronous file work does not hold the daemon's event loop.
 *
 * The module default-exports nothing: it calls `serveWork(table)` when it runs
 * as a worker. Arguments and results are structured-cloned.
 */
import { isMainThread, parentPort, Worker } from "node:worker_threads";

type WorkTable = Record<string, (...args: never[]) => unknown>;

interface Request {
  id: number;
  op: string;
  args: unknown[];
}

interface Failure {
  message: string;
  name: string;
  code?: string;
  stack?: string;
}

type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: Failure };

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Thread {
  worker: Worker;
  pending: Map<number, Pending>;
}

/** Answer requests with the functions of `table`; called by a worker's module. */
export function serveWork(table: WorkTable): void {
  if (isMainThread || parentPort === null) return;
  const port = parentPort;
  port.on("message", ({ id, op, args }: Request) => {
    let reply: Reply;
    try {
      const run = table[op] as ((...args: unknown[]) => unknown) | undefined;
      if (run === undefined) throw new Error(`the worker thread has no work named ${op}`);
      reply = { id, ok: true, value: run(...args) };
    } catch (thrown) {
      const error = thrown instanceof Error ? thrown : new Error(String(thrown));
      const code = (error as { code?: unknown }).code;
      reply = {
        id,
        ok: false,
        error: {
          message: error.message,
          name: error.name,
          ...(typeof code === "string" ? { code } : {}),
          ...(error.stack === undefined ? {} : { stack: error.stack }),
        },
      };
    }
    port.postMessage(reply);
  });
}

/** Runs the functions a worker module serves, on at most `size` threads. */
export class WorkerPool<Table extends { [Op in keyof Table]: (...args: never[]) => unknown }> {
  #module: URL;
  #size: number;
  #revive: (failure: Failure) => Error;
  #threads: Thread[] = [];
  #nextId = 1;

  constructor(options: { module: URL; size: number; revive?: (failure: Failure) => Error }) {
    this.#module = options.module;
    this.#size = options.size;
    this.#revive = options.revive ?? ((failure) => Object.assign(new Error(failure.message), failure));
  }

  run<Op extends keyof Table & string>(op: Op, args: Parameters<Table[Op]>): Promise<ReturnType<Table[Op]>> {
    const thread = this.#pick();
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise((resolve, reject) => {
      thread.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      // Only a busy thread keeps the process alive.
      thread.worker.ref();
      try {
        thread.worker.postMessage({ id, op, args } satisfies Request);
      } catch (error) {
        this.#settle(thread, id);
        reject(error as Error);
      }
    });
  }

  #settle(thread: Thread, id: number): Pending | undefined {
    const pending = thread.pending.get(id);
    thread.pending.delete(id);
    if (thread.pending.size === 0) thread.worker.unref();
    return pending;
  }

  #pick(): Thread {
    const idle = this.#threads.find((thread) => thread.pending.size === 0);
    if (idle !== undefined) return idle;
    if (this.#threads.length < this.#size) return this.#start();
    return this.#threads.reduce((least, thread) => (thread.pending.size < least.pending.size ? thread : least));
  }

  #start(): Thread {
    const worker = new Worker(this.#module);
    const thread: Thread = { worker, pending: new Map() };
    worker.unref();
    worker.on("message", (reply: Reply) => {
      const pending = this.#settle(thread, reply.id);
      if (reply.ok) pending?.resolve(reply.value);
      else pending?.reject(this.#revive(reply.error));
    });
    // A thread that dies fails what it was given; the next request starts a new one.
    const lost = (reason: Error): void => {
      this.#threads = this.#threads.filter((entry) => entry !== thread);
      for (const pending of thread.pending.values()) pending.reject(reason);
      thread.pending.clear();
    };
    worker.on("error", lost);
    worker.on("exit", (code) => lost(new Error(`a worker thread stopped with exit code ${code}`)));
    this.#threads.push(thread);
    return thread;
  }
}
