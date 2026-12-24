/** The worker thread that measures the data directory for `StorageService`. */
import { serveWork } from "../util/worker-pool.ts";
import { MEASURE_WORK } from "./measure.ts";

serveWork(MEASURE_WORK);
