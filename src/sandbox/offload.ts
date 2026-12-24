/**
 * The store's heavy work on worker threads.
 *
 * Two threads for the whole Factory: the work is mostly disk, and a long
 * flatten of one Session must not hold back another Session's Checkpoint.
 */
import { WorkerPool } from "../util/worker-pool.ts";
import type { StoreWork } from "./store-work.ts";
import { SandboxError, type SandboxErrorCode } from "./types.ts";

const pool = new WorkerPool<StoreWork>({
  module: new URL("./store-worker.ts", import.meta.url),
  size: 2,
  revive: (failure) =>
    failure.name === "SandboxError"
      ? new SandboxError(failure.code as SandboxErrorCode, failure.message)
      : Object.assign(new Error(failure.message), failure),
});

export function offload<Op extends keyof StoreWork>(
  op: Op,
  args: Parameters<StoreWork[Op]>,
): Promise<ReturnType<StoreWork[Op]>> {
  return pool.run(op, args);
}
