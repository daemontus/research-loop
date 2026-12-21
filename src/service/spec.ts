/**
 * What the Factory's service needs to know (ticket 17).
 *
 * `pat-a-mat install-service` writes a **systemd user unit** on Linux or a
 * **launchd agent** on macOS that runs `pat-a-mat serve`. Both generators take
 * the same `ServiceSpec`: the absolute path of the Node binary, the absolute
 * path of the `pat-a-mat` command (`bin/pat-a-mat.ts`) and the data directory
 * the service will use.
 *
 * The data directory is resolved with the one rule the daemon and the CLI use
 * (`resolveHome` in `src/daemon/paths.ts`): `--home`, then `PAT_A_MAT_HOME`,
 * then `$XDG_DATA_HOME/pat-a-mat`, then `~/.local/share/pat-a-mat`. It is
 * written into the unit as an absolute path, so the service always serves the
 * data directory the Operator installed it for, whatever the service manager's
 * own environment holds.
 *
 * Nothing here reads the API token, a Secret or any other credential: the
 * generated text names paths only.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { homeDirectory, resolveHome } from "../daemon/paths.ts";

/**
 * The absolute path of the `pat-a-mat` command: `bin/pat-a-mat.ts`, two levels
 * up from this file (`src/service/spec.ts`).
 */
export const BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "pat-a-mat.ts");

/** The arguments the service starts the command with: `serve`. */
export const SERVICE_ARGUMENTS: readonly string[] = ["serve"];

/** The uid of the Operator running the command, or 0 on a platform without uids (the launchd agent needs it). */
export function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

/** Everything a unit or plist generator needs. */
export interface ServiceSpec {
  /** The data directory the service will use, absolute. */
  home: string;
  /** The absolute path of the Node binary that runs the daemon. */
  node: string;
  /** The absolute path of the `pat-a-mat` command (`bin/pat-a-mat.ts`). */
  bin: string;
  /** Where the service's own log goes: `<data dir>/logs/daemon.log`. */
  log: string;
  /** The arguments after the command: `["serve"]`. */
  args: readonly string[];
}

/** How a ServiceSpec is chosen: the data directory may be given as a flag or in the environment. */
export interface ServiceSpecOptions {
  /** `--home`: the data directory. Default: `PAT_A_MAT_HOME`, then the default data directory. */
  home?: string | undefined;
  env?: NodeJS.ProcessEnv;
  /** The Node binary; default `process.execPath` (the Node running the command). */
  node?: string;
  /** The `pat-a-mat` command; default `bin/pat-a-mat.ts` next to this source tree. */
  bin?: string;
}

/** The service's spec, with the data directory resolved by the one rule. */
export function serviceSpec(options: ServiceSpecOptions = {}): ServiceSpec {
  const env = options.env ?? process.env;
  const home = resolveHome(options.home, env);
  return {
    home,
    node: options.node ?? process.execPath,
    bin: options.bin ?? BIN_PATH,
    log: path.join(home, "logs", "daemon.log"),
    args: SERVICE_ARGUMENTS,
  };
}

