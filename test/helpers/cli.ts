/**
 * Test helper: run the `pat-a-mat` command as the Operator would, as a real
 * process, and keep every result so a test can assert that the API token never
 * appeared in an argument, on stdout or on stderr.
 */
import { execFile } from "node:child_process";

import { CLI, REPO_ROOT, type DaemonHandle } from "./daemon.ts";

/** One `pat-a-mat` run: its exit code, its two streams and the argv it got. */
export interface CliResult {
  argv: string[];
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * The environment of a test's CLI run: the runner's own, without any
 * `PAT_A_MAT_*` variable that could point the command at the wrong Factory or
 * leak a token. Each test adds what it wants (`PAT_A_MAT_HOME`, `PAT_A_MAT_URL`,
 * or the connection flags).
 */
export function cliEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("PAT_A_MAT_")) delete env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** Run `pat-a-mat <args>` once and answer with its exit code and streams. */
export function runCli(
  args: readonly string[],
  options: { env?: Record<string, string | undefined>; cwd?: string; timeoutMs?: number } = {},
): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd: options.cwd ?? REPO_ROOT, env: cliEnv(options.env), timeout: options.timeoutMs ?? 120_000 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ argv: [...args], code, stdout, stderr });
      },
    );
  });
}

/**
 * A CLI pointed at one test daemon: `PAT_A_MAT_HOME` finds the token file and
 * `PAT_A_MAT_URL` the address, so no command has to name either. Every run is
 * recorded, and the helper itself refuses a run whose arguments carry the
 * token — a token in argv would be visible to every process of the machine.
 */
export class CliRunner {
  readonly results: CliResult[] = [];
  readonly daemon: DaemonHandle;
  private readonly cwd: string;

  constructor(daemon: DaemonHandle, cwd?: string) {
    this.daemon = daemon;
    this.cwd = cwd ?? REPO_ROOT;
  }

  /** Run one command against this daemon. */
  async run(args: readonly string[], options: { env?: Record<string, string | undefined>; cwd?: string } = {}): Promise<CliResult> {
    if (args.some((arg) => arg.includes(this.daemon.token))) {
      throw new Error("a test must never pass the API token on the command line");
    }
    const result = await runCli(args, {
      env: { PAT_A_MAT_HOME: this.daemon.home, PAT_A_MAT_URL: this.daemon.url, ...options.env },
      cwd: options.cwd ?? this.cwd,
    });
    this.results.push(result);
    return result;
  }

  /** Run one command without the connection environment — the flags must carry it instead. */
  async runWithoutEnv(
    args: readonly string[],
    options: { env?: Record<string, string | undefined>; cwd?: string } = {},
  ): Promise<CliResult> {
    const result = await runCli(args, { env: { ...(options.env ?? {}) }, cwd: options.cwd ?? this.cwd });
    this.results.push(result);
    return result;
  }

  /**
   * Assert that nothing this runner ran printed the token or named it in an
   * argument. Returns the number of runs checked.
   */
  assertTokenNeverLeaked(): number {
    for (const result of this.results) {
      const where = `pat-a-mat ${result.argv.join(" ")}`;
      if (result.argv.join(" ").includes(this.daemon.token)) throw new Error(`${where}: the token is in argv`);
      if (result.stdout.includes(this.daemon.token)) throw new Error(`${where}: the token is on stdout`);
      if (result.stderr.includes(this.daemon.token)) throw new Error(`${where}: the token is on stderr`);
    }
    return this.results.length;
  }
}
