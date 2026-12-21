/**
 * Where the daemon keeps its state.
 *
 * The data directory defaults to `$XDG_DATA_HOME/pat-a-mat` (i.e.
 * `~/.local/share/pat-a-mat`) and can be moved with `PAT_A_MAT_HOME` or the
 * `--home` flag. `resolveHome` is the one rule every part of pat-a-mat uses —
 * the daemon, the CLI's token lookup, the service unit and the setup state —
 * so a data directory is the same everywhere.
 */
import os from "node:os";
import path from "node:path";

/** Everything the daemon needs on disk, derived from the data directory. */
export interface DaemonPaths {
  /** The data directory itself. */
  home: string;
  /** The SQLite database file. */
  database: string;
  /** The owner-only file holding the API token. */
  token: string;
  /** The owner-only secrets file: Provider API keys and the named Secrets (ticket 09). */
  secrets: string;
  /**
   * The running marker (ticket 15): written when the daemon starts listening
   * and removed when it shuts down cleanly. A marker that is still there when
   * the next daemon starts means the previous run did not shut down cleanly —
   * that is the crash notice's signal, and only that.
   */
  running: string;
}

/** The user's home directory as the given environment sees it: `HOME` when it is set, else the account's own. */
export function homeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME;
  if (home !== undefined && home.trim() !== "") return path.resolve(home.trim());
  return os.homedir();
}

/** The data directory used when neither the flag nor the environment says otherwise. */
export function defaultHome(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_DATA_HOME;
  const base = xdg && xdg.trim() !== "" ? path.resolve(xdg.trim()) : path.join(homeDirectory(env), ".local", "share");
  return path.join(base, "pat-a-mat");
}

/** Resolve the data directory: flag, then `PAT_A_MAT_HOME`, then the default. */
export function resolveHome(flag?: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.PAT_A_MAT_HOME;
  const raw = flag ?? (fromEnv && fromEnv.trim() !== "" ? fromEnv : undefined);
  const chosen = raw ?? defaultHome(env);
  return path.resolve(chosen);
}

/** Derive every path the daemon uses from one data directory. */
export function resolvePaths(home: string): DaemonPaths {
  const absolute = path.resolve(home);
  return {
    home: absolute,
    database: path.join(absolute, "factory.db"),
    token: path.join(absolute, "token"),
    secrets: path.join(absolute, "secrets.json"),
    running: path.join(absolute, "daemon.running"),
  };
}
