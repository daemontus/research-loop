/**
 * Writing and enabling the Factory's service (ticket 17).
 *
 * On Linux that is the systemd **user unit** (`src/service/systemd.ts`), on
 * macOS the launchd **agent** (`src/service/launchd.ts`). Both go into a
 * per-user directory, so nothing here needs root — and nothing here ever runs
 * as root.
 *
 * Enabling is deliberately narrow: the service is only enabled when the file
 * was written to the platform's own service directory (never to a `--target-dir`
 * of the Operator's or a test's choosing) and `--no-enable` was not given. The
 * commands are run as the current user (`systemctl --user …` / `launchctl
 * bootstrap gui/<uid> …`); when the service manager cannot be reached — a
 * container without a systemd user session, for example — the file stays
 * written and the exact commands are reported so the Operator can run them.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { SYSTEMD_ENABLE_COMMANDS, SYSTEMD_UNIT_NAME, systemdUnit, systemdUnitDir } from "./systemd.ts";
import { LAUNCHD_PLIST_NAME, launchdAgentDir, launchdBootstrapCommand, launchdPlist } from "./launchd.ts";
import { currentUid, type ServiceSpec } from "./spec.ts";

/** Which service manager to generate for. */
export type ServicePlatform = "linux" | "darwin";

/** The file mode of the generated unit or plist: readable, owned by the Operator. */
export const SERVICE_FILE_MODE = 0o644;

/** One command run by the installer. */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Set when the command could not be started at all (no such binary, for example). */
  error?: string;
}

/** How the installer runs a command; a test passes its own recorder. */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<CommandResult>;

/** The real runner: no shell, a 20 s cap, the given environment. */
export const runCommand: CommandRunner = (command, args, env) =>
  new Promise<CommandResult>((resolve) => {
    execFile(command, [...args], { env, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ code: 0, stdout, stderr });
        return;
      }
      const code = typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr, error: error.message });
    });
  });

/** What `install-service` was asked to do. */
export interface InstallServiceOptions {
  platform: ServicePlatform;
  spec: ServiceSpec;
  /** Write the file into this directory instead of the platform's service directory. Never enables. */
  targetDir?: string | undefined;
  /** Print the unit (or plist) and change nothing on disk. */
  print?: boolean;
  /** Write the file but do not enable or start the service. */
  noEnable?: boolean;
  env?: NodeJS.ProcessEnv;
  /** The command runner; a test substitutes a recorder. */
  run?: CommandRunner;
}

/** What `install-service` did. */
export interface InstallResult {
  platform: ServicePlatform;
  /** The path of the unit or plist (the path it was written to, or would be). */
  file: string;
  /** The generated text: the content of the file, or what was printed. */
  text: string;
  /** True when the file was written. */
  written: boolean;
  /** True when the service was enabled and started. */
  enabled: boolean;
  /** The commands that enable and start the service, whether they ran or not. */
  commands: string[];
  /**
   * What happened with enabling: `enabled and started` (and, on a second line, what would stop it), `not enabled: --no-enable`,
   * `not enabled: written to a directory of your choosing`, or why the service
   * manager could not be reached (the Operator then runs `commands`).
   */
  note: string;
}

/** Where the platform's service file belongs. */
export function defaultServiceDir(platform: ServicePlatform, env: NodeJS.ProcessEnv = process.env): string {
  return platform === "linux" ? systemdUnitDir(env) : launchdAgentDir(env);
}

/** The file name of the platform's service file. */
export function serviceFileName(platform: ServicePlatform): string {
  return platform === "linux" ? SYSTEMD_UNIT_NAME : LAUNCHD_PLIST_NAME;
}

/** The text of the platform's service file. */
export function serviceText(platform: ServicePlatform, spec: ServiceSpec): string {
  return platform === "linux" ? systemdUnit(spec) : launchdPlist(spec);
}

/** The commands that enable and start the service. */
export function enableCommands(platform: ServicePlatform, file: string, uid: number): string[] {
  return platform === "linux" ? [...SYSTEMD_ENABLE_COMMANDS] : [launchdBootstrapCommand(file, uid)];
}

/** Write the file atomically (a temporary neighbour, then a rename) with mode 0644. */
function writeServiceFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, text, { encoding: "utf8", mode: SERVICE_FILE_MODE });
  fs.chmodSync(temporary, SERVICE_FILE_MODE);
  fs.renameSync(temporary, file);
}

/** Write the unit or plist and, unless asked not to, enable and start the service. */
export async function installService(options: InstallServiceOptions): Promise<InstallResult> {
  const env = options.env ?? process.env;
  const { platform, spec } = options;
  const text = serviceText(platform, spec);
  const dir = options.targetDir ?? defaultServiceDir(platform, env);
  const file = path.join(dir, serviceFileName(platform));
  const uid = currentUid();
  const commands = enableCommands(platform, file, uid);

  if (options.print === true) {
    return {
      platform,
      file,
      text,
      written: false,
      enabled: false,
      commands,
      note: "printed only: nothing was written and the service was not enabled",
    };
  }

  // The launchd agent writes its output to `<data dir>/logs/daemon.log`, and
  // launchd does not create that directory: make it before the agent starts.
  if (platform === "darwin") {
    fs.mkdirSync(path.dirname(spec.log), { recursive: true, mode: 0o700 });
  }
  writeServiceFile(file, text);

  if (options.targetDir !== undefined) {
    return {
      platform,
      file,
      text,
      written: true,
      enabled: false,
      commands,
      note: `not enabled: written to a directory of your choosing (${dir}); the service manager was not called`,
    };
  }
  if (options.noEnable === true) {
    return { platform, file, text, written: true, enabled: false, commands, note: "not enabled: --no-enable" };
  }

  const run = options.run ?? runCommand;
  const failure = await enableService(platform, file, env, run);
  if (failure === null) {
    const stops = platform === "linux" && !(await lingers(env, run));
    const note = stops ? `enabled and started\n${LINGER_HINT}` : "enabled and started";
    return { platform, file, text, written: true, enabled: true, commands, note };
  }
  return {
    platform,
    file,
    text,
    written: true,
    enabled: false,
    commands,
    note: `the file is written, but the service could not be enabled here (${failure}); run these commands yourself:\n  ${commands.join("\n  ")}`,
  };
}

/** What the Operator of a server has to know: by default a user's services end with their last login session. */
export const LINGER_HINT =
  "the service stops when you log out, and does not start with the machine; to keep it running: loginctl enable-linger";

/** Whether systemd keeps this user's services running without a login session (true when nobody can say). */
async function lingers(env: NodeJS.ProcessEnv, run: CommandRunner): Promise<boolean> {
  const result = await run("loginctl", ["show-user", String(currentUid()), "--property=Linger"], env);
  return result.code !== 0 || !/^Linger=no$/m.test(result.stdout);
}

/**
 * Enable and start the service. Answers null on success, or the reason it did
 * not work (the first failing command's output, cut to one line).
 */
async function enableService(
  platform: ServicePlatform,
  file: string,
  env: NodeJS.ProcessEnv,
  run: CommandRunner,
): Promise<string | null> {
  const steps: Array<[string, string[]]> =
    platform === "linux"
      ? [
          ["systemctl", ["--user", "daemon-reload"]],
          ["systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT_NAME]],
        ]
      : [["launchctl", ["bootstrap", `gui/${currentUid()}`, file]]];
  for (const [command, args] of steps) {
    const result = await run(command, args, env);
    if (result.code === 0) continue;
    const detail = oneLine(result.stderr) || oneLine(result.stdout) || result.error || `exit code ${result.code}`;
    return `${command} ${args.join(" ")} failed: ${detail}`;
  }
  return null;
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= 200 ? flat : `${flat.slice(0, 199)}…`;
}
