/** The worker thread's side of `offload.ts`. */
import { serveWork } from "../util/worker-pool.ts";
import { STORE_WORK } from "./store-work.ts";

serveWork(STORE_WORK);
