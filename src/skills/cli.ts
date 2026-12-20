/**
 * The `skills` CLI on the host: how the Factory installs a skill from
 * skills.sh.
 *
 * skills.sh has no plain HTTP API for installing a skill; its documented
 * installer is the `skills` CLI (`npm install -g skills`, or `npx skills`).
 * The Factory runs it **on the host**, never inside a Container, in a fresh
 * temporary working directory and with the `--agent claude-code --copy --json`
 * options, so the installed files land in a directory the Factory controls
 * (`<workdir>/.claude/skills/<name>`) and the result comes back as JSON.
 *
 *   skills add <ref> [--skill <name>] -y --copy --agent claude-code --json --no-telemetry
 *
 * Facts that shape this module:
 *
 * - The CLI is invoked with an **argv array** (`spawn`, no shell): a ref or a
 *   skill selector is never interpolated into a command line. Both are
 *   validated (no leading `-`, no control characters), because a value that
 *   starts with `-` would be read as an option.
 * - The child process gets an **allow-listed environment** (PATH, HOME, TMPDIR,
 *   locale, proxy and certificate variables, npm's cache directory) — never
 *   the daemon's own environment, which may hold the Factory token or test
 *   sentinels.
 * - Output is captured (capped) with a timeout, and the whole runner is a seam
 *   (`SkillsCli`) so tests can use a fake `skills` binary on a temporary PATH
 *   and never touch the network.
 * - Which binary: `PAT_A_MAT_SKILLS_CLI` if set (an explicit path), else
 *   `skills` found on the `PATH`, else `npx -y skills@<SKILLS_CLI_PACKAGE>`.
 *   When none of those exists the install fails with `skills_cli_unavailable`.
 *
 * `--json` writes a JSON array of results to **stdout** (the human-readable
 * summary goes to stderr); a project install also writes `skills-lock.json`
 * in the working directory, whose entry holds the resolved `commit` — that is
 * the version the Factory records for a skills.sh skill.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** The npm package (and version) the `npx` fallback runs; the version exercised in development. */
export const SKILLS_CLI_PACKAGE = "skills@1.11.0";
/** How long one `skills add` may run. */
export const SKILLS_CLI_TIMEOUT_MS = 120_000;
/** Most bytes of the CLI's output that are kept. */
export const SKILLS_CLI_OUTPUT_CAP = 256 * 1024;
/** The agent directory the CLI copies into (`<workdir>/.claude/skills/<name>`). */
export const SKILLS_CLI_AGENT = "claude-code";

/** The CLI could not be found or started at all. */
export class SkillsCliUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillsCliUnavailableError";
  }
}

/** What the `skills` CLI produced for one install. */
export interface SkillsCliRun {
  /** The full argv it was started with (argv[0] is the binary). */
  argv: string[];
  /** Exit code, or null when it never exited (spawn error or timeout). */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
}

/** One installed skill, as the CLI's `--json` output reports it. */
export interface SkillsCliInstalled {
  name: string;
  status: string;
  source: string | null;
  ref: string | null;
  hash: string | null;
  /** Absolute path of the installed skill folder, as the CLI reported it (untrusted). */
  path: string | null;
}

/** Request to install one skill from skills.sh. */
export interface SkillsCliAddRequest {
  /** The skills.sh package: `owner/repo`, a package name, or a URL. */
  ref: string;
  /** The skill inside the package, when it holds several (`--skill`). */
  skill?: string;
}

/** The injectable seam: run one `skills add`. */
export interface SkillsCli {
  /** The command line `add` would run (for logs and errors), or null when no CLI is available. */
  command(): { command: string; prefixArgs: string[] } | null;
  add(request: SkillsCliAddRequest, options: { cwd: string; signal?: AbortSignal }): Promise<SkillsCliRun>;
}

/** The `add` arguments after the binary (and any `npx` prefix), with no shell in sight. */
export function skillsAddArgs(request: SkillsCliAddRequest): string[] {
  const args = ["add", request.ref];
  if (request.skill !== undefined && request.skill !== "") args.push("--skill", request.skill);
  args.push(
    "-y",
    "--copy",
    "--agent",
    SKILLS_CLI_AGENT,
    "--json",
    "--no-telemetry",
  );
  return args;
}

/** True when `file` exists and can be executed. */
function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Find an executable on a PATH value, or null. */
export function findExecutableOnPath(name: string, pathValue: string | undefined): string | null {
  if (name.includes("/") || name.includes("\\")) return executable(name) ? name : null;
  for (const dir of (pathValue ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, name);
    if (executable(candidate)) return candidate;
  }
  return null;
}

/**
 * Which binary `skills add` runs: `PAT_A_MAT_SKILLS_CLI` when the Operator set
 * it (an explicit executable path), else `skills` on the PATH, else `npx`
 * running `SKILLS_CLI_PACKAGE`. Null when none is usable.
 */
export function skillsCliCommand(
  env: NodeJS.ProcessEnv = process.env,
): { command: string; prefixArgs: string[] } | null {
  const configured = env.PAT_A_MAT_SKILLS_CLI?.trim();
  if (configured !== undefined && configured !== "") {
    return executable(configured) ? { command: configured, prefixArgs: [] } : null;
  }
  const skills = findExecutableOnPath("skills", env.PATH);
  if (skills !== null) return { command: skills, prefixArgs: [] };
  const npx = findExecutableOnPath("npx", env.PATH);
  if (npx !== null) return { command: npx, prefixArgs: ["-y", SKILLS_CLI_PACKAGE] };
  return null;
}

/**
 * The environment the CLI child may see: only what it needs to start and
 * reach the network. Nothing else from the daemon's environment is passed.
 */
export function skillsCliEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allow = [
    "PATH",
    "HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "npm_config_cache",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
  ];
  const out: NodeJS.ProcessEnv = {
    PATH: env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    // Keep the CLI from popping an interactive prompt or color codes.
    NO_COLOR: "1",
    CI: "1",
  };
  for (const key of allow) {
    const value = env[key];
    if (value !== undefined && value !== "") out[key] = value;
  }
  return out;
}

/** Options for `createSkillsCli`. */
export interface SkillsCliOptions {
  env?: NodeJS.ProcessEnv;
  /** Kill one `add` after this many milliseconds (default `SKILLS_CLI_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Override the command resolution (tests). */
  command?: () => { command: string; prefixArgs: string[] } | null;
}

/**
 * The real runner: `spawn` with an argv array, a timeout, capped output and an
 * allow-listed environment. It resolves with what happened; a non-zero exit is
 * not an exception, only a CLI that is not there at all is.
 */
export function createSkillsCli(options: SkillsCliOptions = {}): SkillsCli {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? SKILLS_CLI_TIMEOUT_MS;
  const resolve = options.command ?? ((): { command: string; prefixArgs: string[] } | null => skillsCliCommand(env));

  return {
    command: resolve,
    add: async (request, runOptions): Promise<SkillsCliRun> => {
      const resolved = resolve();
      if (resolved === null) {
        throw new SkillsCliUnavailableError(
          "the `skills` CLI is not available: install it with `npm install -g skills` (or set PAT_A_MAT_SKILLS_CLI " +
            "to its path), or make sure npx is on the PATH",
        );
      }
      const argv = [resolved.command, ...resolved.prefixArgs, ...skillsAddArgs(request)];
      return await new Promise<SkillsCliRun>((resolveRun) => {
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let settled = false;
        const child = spawn(argv[0] as string, argv.slice(1), {
          cwd: runOptions.cwd,
          env: skillsCliEnv(env),
          stdio: ["ignore", "pipe", "pipe"],
        });
        const cap = (current: string, chunk: Buffer): string => {
          const next = current + chunk.toString("utf8");
          return next.length <= SKILLS_CLI_OUTPUT_CAP ? next : next.slice(0, SKILLS_CLI_OUTPUT_CAP);
        };
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout = cap(stdout, chunk);
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr = cap(stderr, chunk);
        });
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, timeoutMs);
        const onAbort = (): void => {
          child.kill("SIGKILL");
        };
        runOptions.signal?.addEventListener("abort", onAbort, { once: true });
        const finish = (exitCode: number | null, spawnError: string | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          runOptions.signal?.removeEventListener("abort", onAbort);
          resolveRun({ argv, exitCode, stdout, stderr, timedOut, spawnError });
        };
        child.once("error", (error: NodeJS.ErrnoException) => {
          finish(null, error.code === "ENOENT" ? `cannot start ${argv[0]}: not found` : `cannot start ${argv[0]}: ${error.message}`);
        });
        child.once("close", (code) => {
          finish(code, null);
        });
      });
    },
  };
}

/**
 * Pull the JSON array out of the CLI's stdout (`--json`). The CLI writes it
 * alone on stdout; a leading or trailing blank line is tolerated.
 */
export function parseSkillsCliJson(stdout: string): unknown[] | null {
  const trimmed = stdout.trim();
  if (trimmed === "") return null;
  const tryParse = (text: string): unknown[] | null => {
    try {
      const parsed: unknown = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(trimmed);
  if (direct !== null) return direct;
  const start = trimmed.indexOf("[");
  const end = trimmed.lastIndexOf("]");
  if (start >= 0 && end > start) return tryParse(trimmed.slice(start, end + 1));
  return null;
}

/** The installed-skill entries of the CLI's JSON output, defensively read. */
export function installedFromCliOutput(stdout: string): SkillsCliInstalled[] {
  const parsed = parseSkillsCliJson(stdout);
  if (parsed === null) return [];
  const out: SkillsCliInstalled[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "";
    const status = typeof record.status === "string" ? record.status : "";
    if (name === "") continue;
    out.push({
      name,
      status,
      source: typeof record.source === "string" ? record.source : null,
      ref: typeof record.ref === "string" ? record.ref : null,
      hash: typeof record.hash === "string" ? record.hash : null,
      path: typeof record.path === "string" ? record.path : null,
    });
  }
  return out;
}

/** One entry of a project's `skills-lock.json`, as the CLI writes it. */
export interface SkillsLockEntry {
  name: string;
  commit: string | null;
  computedHash: string | null;
  source: string | null;
  skillPath: string | null;
}

/** Read the CLI's `skills-lock.json` in a working directory, if it wrote one. */
export function readSkillsLock(workdir: string): SkillsLockEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(workdir, "skills-lock.json"), "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const skills = (parsed as { skills?: unknown }).skills;
  if (typeof skills !== "object" || skills === null) return [];
  const out: SkillsLockEntry[] = [];
  for (const [name, raw] of Object.entries(skills as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const record = raw as Record<string, unknown>;
    out.push({
      name,
      commit: typeof record.commit === "string" ? record.commit : null,
      computedHash: typeof record.computedHash === "string" ? record.computedHash : null,
      source: typeof record.source === "string" ? record.source : null,
      skillPath: typeof record.skillPath === "string" ? record.skillPath : null,
    });
  }
  return out;
}
