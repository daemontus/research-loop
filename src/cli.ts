/**
 * The `pat-a-mat` command line.
 *
 * For now it has one subcommand, `serve`, which starts the Factory daemon.
 * Ticket 16 adds the thin client commands (`launch`, `ls`, `pause`, ...) that
 * talk to a running daemon.
 */
import { DEFAULT_HOST, DEFAULT_PORT, startDaemon } from "./daemon/server.ts";
import { resolveHome } from "./daemon/paths.ts";
import { PACKAGE_NAME, VERSION } from "./version.ts";

const USAGE = `${PACKAGE_NAME} ${VERSION}

Usage:
  pat-a-mat serve [options]      Run the Factory daemon (default command)
  pat-a-mat --version            Print the version
  pat-a-mat --help               Print this help

serve options:
  --home <dir>    Data directory (default: $PAT_A_MAT_HOME, else ~/.local/share/pat-a-mat)
  --port <n>      TCP port (default: $PAT_A_MAT_PORT, else ${DEFAULT_PORT}; 0 picks a free port)
  --host <addr>   Bind address (default: $PAT_A_MAT_BIND, else ${DEFAULT_HOST})

Environment:
  PAT_A_MAT_HOME    Data directory, holding factory.db and the API token file
  PAT_A_MAT_PORT    TCP port
  PAT_A_MAT_BIND    Bind address (loopback by default; opt in to LAN or Tailscale)
  PAT_A_MAT_TOKEN   Use this API token instead of the one in the data directory

The API token is created on first run in <data dir>/token (mode 0600). Every API
request, the health check included, needs it:
  curl -H "Authorization: Bearer $(cat <data dir>/token)" http://${DEFAULT_HOST}:${DEFAULT_PORT}/api/health
`;

/** What `serve` was asked to do. */
export interface ServeArgs {
  home?: string;
  port?: number;
  host?: string;
}

class UsageError extends Error {}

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

  if (command === "--help" || command === "-h" || command === "help") {
    out(USAGE);
    return 0;
  }
  if (command === "--version" || command === "-v" || command === "version") {
    out(VERSION);
    return 0;
  }
  if (command !== undefined && command !== "serve") {
    err(`pat-a-mat: unknown command: ${command}`);
    err(USAGE);
    return 2;
  }

  if (rest.includes("--help") || rest.includes("-h")) {
    out(USAGE);
    return 0;
  }

  let args: ServeArgs;
  try {
    args = parseServeArgs(rest);
  } catch (error) {
    if (error instanceof UsageError) {
      err(`pat-a-mat: ${error.message}`);
      err(USAGE);
      return 2;
    }
    throw error;
  }

  const host = args.host ?? envHost(env) ?? DEFAULT_HOST;
  const port = args.port ?? envPort(env) ?? DEFAULT_PORT;
  const home = resolveHome(args.home, env);

  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const daemon = await startDaemon({
    home,
    port,
    host,
    env,
    log: out,
  });
  if (!loopback) {
    out(`warning: bound to ${host}, not loopback: anyone who can reach this address and has the token can drive the Factory`);
  }

  return await new Promise<number>((resolve) => {
    const stop = (signal: string): void => {
      out(`\n${signal}: stopping the Factory`);
      void daemon.close().then(() => resolve(0));
    };
    process.once("SIGINT", () => stop("SIGINT"));
    process.once("SIGTERM", () => stop("SIGTERM"));
  });
}
