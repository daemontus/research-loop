/**
 * The `pat-a-mat` command line.
 *
 * `serve` starts the Factory daemon; `install-service` writes the service file
 * that runs it (`src/service/`); every other command (`launch`, `ls`, `pause`,
 * `resume`, `abort`, `message`, `export`) is a thin client of the daemon's REST
 * API (`docs/v2/api.md`) — it never calls a model, Podman or the store itself.
 * The command table in `src/cli/spec.ts` is the single source of both the
 * parser and `--help`.
 *
 * Exit codes: 0 success, 1 an API or other error, 2 a wrong command line.
 */
import { runClientCommand } from "./cli/commands.ts";
import { CliError, ApiRequestError, UsageError } from "./cli/errors.ts";
import { installServiceCommand } from "./cli/service.ts";
import { resolveConnection, DaemonClient } from "./cli/client.ts";
import { commandHelp, parseArgs, topLevelHelp } from "./cli/parse.ts";
import { COMMANDS, CONNECTION_OPTIONS, findCommand, SERVE_OPTIONS, type CliCommandSpec } from "./cli/spec.ts";
import { DEFAULT_HOST, DEFAULT_PORT, startDaemon, type Daemon } from "./daemon/server.ts";
import { resolveHome } from "./daemon/paths.ts";
import { errorMessage } from "./errors.ts";
import { PACKAGE_NAME, VERSION } from "./version.ts";

/** The exit code of a successful command. */
export const EXIT_OK = 0;
/** The exit code of a command that failed: an API error, an unreachable Factory, a file. */
export const EXIT_ERROR = 1;
/** The exit code of a wrong command line: an unknown option, a missing or conflicting argument. */
export const EXIT_USAGE = 2;

const HEADER = `${PACKAGE_NAME} ${VERSION}`;

/** `pat-a-mat --help`: every command, the `serve` options, the connection options and the exit codes. */
export const USAGE = `${topLevelHelp(COMMANDS, SERVE_OPTIONS, CONNECTION_OPTIONS, HEADER)}\n`;

/** What `serve` was asked to do. */
export interface ServeArgs {
  home?: string;
  port?: number;
  host?: string;
}

function parsePort(raw: string): number {
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || String(port) !== raw.trim() || port < 0 || port > 65535) {
    throw new UsageError(`invalid port: ${raw}`);
  }
  return port;
}

/** Parse the flags of `serve`. */
export function parseServeArgs(argv: string[]): ServeArgs {
  const args: ServeArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new UsageError(`${flag} needs a value`);
      index += 1;
      return value;
    };
    switch (flag) {
      case "--home":
        args.home = next();
        break;
      case "--port":
        args.port = parsePort(next());
        break;
      case "--host":
        args.host = next();
        break;
      default:
        throw new UsageError(`unknown option: ${String(flag)}`);
    }
  }
  return args;
}

function envPort(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.PAT_A_MAT_PORT;
  return raw !== undefined && raw.trim() !== "" ? parsePort(raw) : undefined;
}

function envHost(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.PAT_A_MAT_BIND;
  return raw !== undefined && raw.trim() !== "" ? raw.trim() : undefined;
}

/** Run the command line; resolves with the process exit code. */
export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const out = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const err = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };

  const [command, ...rest] = argv;

  if (command === "--help" || command === "-h") {
    out(USAGE);
    return EXIT_OK;
  }
  if (command === "help") {
    const wanted = rest.find((arg) => !arg.startsWith("-"));
    if (wanted === undefined) {
      // `pat-a-mat help [--help]`: the whole command set.
      out(rest.some((arg) => arg === "--help" || arg === "-h") ? commandHelp(findCommand("help") as CliCommandSpec) : USAGE);
      return EXIT_OK;
    }
    const spec = findCommand(wanted);
    if (spec === undefined) {
      err(`pat-a-mat: unknown command: ${wanted}`);
      err(USAGE);
      return EXIT_USAGE;
    }
    out(commandHelp(spec));
    return EXIT_OK;
  }
  if (command === "--version" || command === "-v" || command === "version") {
    out(VERSION);
    return EXIT_OK;
  }
  if (command === "serve" || command === undefined) {
    if (rest.includes("--help") || rest.includes("-h")) {
      out(commandHelp(findCommand("serve") as CliCommandSpec));
      return EXIT_OK;
    }
    return await serve(rest, env, out, err);
  }

  const spec = findCommand(command);
  if (spec === undefined) {
    err(`pat-a-mat: unknown command: ${command}`);
    err(USAGE);
    return EXIT_USAGE;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    out(commandHelp(spec));
    return EXIT_OK;
  }
  if (spec.name === "install-service") {
    // A local command: it writes the service file and never talks to a Factory.
    return await installServiceCommand(rest, env, {
      out,
      write: (text) => {
        process.stdout.write(text);
      },
      err,
    });
  }
  return await clientCommand(spec, rest, env, out, err);
}

/** Run one of the client commands (`launch`, `ls`, `pause`, …) against a running Factory. */
async function clientCommand(
  spec: CliCommandSpec,
  argv: string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  let json = false;
  try {
    const parsed = parseArgs(spec, argv);
    json = parsed.flags.has("--json");
    // The connection — and with it the API token — is resolved when the
    // command first needs it, so a wrong command line is refused before that.
    let client: DaemonClient | null = null;
    await runClientCommand({
      spec,
      parsed,
      client: () => {
        client ??= new DaemonClient(
          resolveConnection(
            { url: parsed.values.get("--url")?.[0], home: parsed.values.get("--home")?.[0] },
            env,
          ),
        );
        return client;
      },
      json,
      io: { out, err },
      cwd: process.cwd(),
    });
    return EXIT_OK;
  } catch (error) {
    if (error instanceof UsageError) {
      err(`pat-a-mat: ${error.message}`);
      err(`Usage: ${spec.usage}`);
      return EXIT_USAGE;
    }
    if (error instanceof ApiRequestError) {
      if (json) out(JSON.stringify(error.body ?? { error: { code: error.code, message: error.message } }));
      err(`pat-a-mat: ${error.message}`);
      return EXIT_ERROR;
    }
    if (error instanceof CliError) {
      err(`pat-a-mat: ${error.message}`);
      return error.exitCode;
    }
    err(`pat-a-mat: ${errorMessage(error)}`);
    return EXIT_ERROR;
  }
}

/** `pat-a-mat serve`: run the Factory daemon until SIGINT or SIGTERM. */
async function serve(
  rest: string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  let args: ServeArgs;
  try {
    args = parseServeArgs(rest);
  } catch (error) {
    if (error instanceof UsageError) {
      err(`pat-a-mat: ${error.message}`);
      err(commandHelp(findCommand("serve") as CliCommandSpec));
      return EXIT_USAGE;
    }
    throw error;
  }

  const host = args.host ?? envHost(env) ?? DEFAULT_HOST;
  const port = args.port ?? envPort(env) ?? DEFAULT_PORT;
  const home = resolveHome(args.home, env);

  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  // The signal handlers go in **before** the daemon starts. A SIGTERM that
  // lands between the `listening on` line and the handler registration would
  // otherwise kill the process with the default action instead of stopping
  // the Factory — and anything that stops a daemon the moment it is up (the
  // tests do) lands in that window on a loaded machine. A signal that arrives
  // while the daemon is still starting is acted on as soon as it is up.
  let daemon: Daemon | null = null;
  let stopping: string | null = null;
  let finish: (code: number) => void = () => {};
  const closed = new Promise<number>((resolve) => {
    finish = resolve;
  });
  const stop = (signal: string): void => {
    if (stopping !== null) return;
    stopping = signal;
    out(`\n${signal}: stopping the Factory`);
    if (daemon !== null) void daemon.close().then(() => finish(EXIT_OK));
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));

  const started = await startDaemon({
    home,
    port,
    host,
    env,
    log: out,
  });
  daemon = started;
  if (!loopback) {
    out(
      `warning: bound to ${host}, not loopback: anyone who can reach this address and has the token can drive the Factory`,
    );
  }
  if (stopping !== null) void started.close().then(() => finish(EXIT_OK));

  return await closed;
}
