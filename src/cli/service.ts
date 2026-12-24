/**
 * `pat-a-mat install-service`: write (and, when it can, enable) the Factory's
 * systemd user unit on Linux or launchd agent on macOS (ticket 17).
 *
 * This is a local command: it needs no running Factory, no API token and no
 * root. It writes one file into a per-user directory and runs the user's own
 * service manager (`systemctl --user …` or `launchctl bootstrap gui/<uid> …`).
 *
 * `--print`, `--target-dir` and `--no-enable` exist for scripts and tests: with
 * any of them nothing is enabled, and with `--target-dir` the file goes where
 * the Operator said instead of the service directory.
 */
import { installService, type ServicePlatform } from "../service/install.ts";
import { serviceSpec } from "../service/spec.ts";
import { CliError, UsageError } from "./errors.ts";
import { parseArgs, positionalArgs } from "./parse.ts";
import { findCommand, type CliCommandSpec } from "./spec.ts";

/** Where the command's output goes: lines on stdout, raw text for `--print`, lines on stderr. */
export interface ServiceCommandIO {
  out: (line: string) => void;
  write: (text: string) => void;
  err: (line: string) => void;
}

/** The platform's own service manager, or undefined on a platform that has neither. */
export function defaultPlatform(platform: NodeJS.Platform = process.platform): ServicePlatform | undefined {
  if (platform === "linux") return "linux";
  if (platform === "darwin") return "darwin";
  return undefined;
}

/** Parse `--platform`: only `linux` and `darwin` exist. */
export function parsePlatform(raw: string): ServicePlatform {
  if (raw === "linux" || raw === "darwin") return raw;
  throw new UsageError(`unknown --platform: ${raw} (one of linux, darwin)`);
}

/** Run `pat-a-mat install-service`. Answers the process exit code. */
export async function installServiceCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: ServiceCommandIO,
): Promise<number> {
  const spec = findCommand("install-service") as CliCommandSpec;
  try {
    const parsed = parseArgs(spec, argv);
    positionalArgs(spec, parsed);
    const requested = parsed.values.get("--platform")?.[0];
    const platform = requested === undefined ? defaultPlatform() : parsePlatform(requested);
    if (platform === undefined) {
      throw new CliError(
        `pat-a-mat install-service has no service manager for ${process.platform}: pass --platform linux or --platform darwin`,
      );
    }
    const service = serviceSpec({ home: parsed.values.get("--home")?.[0], env });
    const result = await installService({
      platform,
      spec: service,
      targetDir: parsed.values.get("--target-dir")?.[0],
      print: parsed.flags.has("--print"),
      noEnable: parsed.flags.has("--no-enable"),
      env,
    });
    if (parsed.flags.has("--print")) {
      io.write(result.text);
      return 0;
    }
    io.out(`wrote ${result.file}`);
    if (result.enabled) {
      io.out(`enabled and started ${result.platform === "linux" ? "pat-a-mat.service" : "dev.pat-a-mat.daemon"}`);
      for (const line of result.note.split("\n").slice(1)) io.out(line);
    } else {
      for (const line of result.note.split("\n")) io.err(line);
    }
    io.out(`data directory: ${service.home}`);
    io.out(`Dashboard: ${dashboardUrl(env)}`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`pat-a-mat: ${error.message}`);
      io.err(`Usage: ${spec.usage}`);
      return 2;
    }
    if (error instanceof CliError) {
      io.err(`pat-a-mat: ${error.message}`);
      return error.exitCode;
    }
    io.err(`pat-a-mat: ${(error as Error).message}`);
    return 1;
  }
}

/** Where the Dashboard will answer: the port and bind address the daemon defaults to. */
function dashboardUrl(env: NodeJS.ProcessEnv): string {
  const port = env.PAT_A_MAT_PORT !== undefined && env.PAT_A_MAT_PORT.trim() !== "" ? env.PAT_A_MAT_PORT.trim() : "8787";
  const host = env.PAT_A_MAT_BIND !== undefined && env.PAT_A_MAT_BIND.trim() !== "" ? env.PAT_A_MAT_BIND.trim() : "127.0.0.1";
  return `http://${host}:${port}`;
}
