/**
 * Parsing a command line against the command table (`src/cli/spec.ts`) and
 * printing the help from the same table.
 *
 * The parser is hand-rolled on purpose: there are no dependencies, the error
 * messages are ours (exit code 2, `pat-a-mat: …`), `--flag=value` and
 * `--flag value` both work, and a repeatable option keeps every value in the
 * order given.
 */
import { CONNECTION_OPTIONS, optionsOf, type CliCommandSpec, type CliOption } from "./spec.ts";
import { UsageError } from "./errors.ts";

/** What one command line asked for. */
export interface ParsedArgs {
  /** Every option that takes a value, with its values in the order given. */
  values: Map<string, string[]>;
  /** The switches that were given (the options with no value). */
  flags: Set<string>;
  /** The positional arguments, in order. */
  positionals: string[];
}

/** Parse `argv` (the arguments after the command's name) against `spec`. */
export function parseArgs(spec: CliCommandSpec, argv: readonly string[]): ParsedArgs {
  const known = new Map<string, CliOption>();
  for (const option of optionsOf(spec)) known.set(option.flag, option);

  const parsed: ParsedArgs = { values: new Map(), flags: new Set(), positionals: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--") {
      parsed.positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      parsed.positionals.push(arg);
      continue;
    }
    if (!arg.startsWith("--")) throw new UsageError(`unknown option for ${spec.name}: ${arg}`);
    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);
    const option = known.get(flag);
    if (option === undefined) throw new UsageError(`unknown option for ${spec.name}: ${flag}`);
    if (option.value === undefined) {
      if (inline !== undefined) throw new UsageError(`${flag} takes no value`);
      parsed.flags.add(flag);
      continue;
    }
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined) throw new UsageError(`${flag} needs a value: ${flag} ${option.value}`);
      value = next;
      index += 1;
    }
    const values = parsed.values.get(flag);
    if (values === undefined) {
      parsed.values.set(flag, [value]);
      continue;
    }
    if (option.repeatable !== true) throw new UsageError(`${flag} was given more than once`);
    values.push(value);
  }
  return parsed;
}

/**
 * The positional arguments of a command, checked against the command's
 * argument list. A variadic last argument (`message <session> <agent> <text>`)
 * takes every remaining argument, joined with single spaces.
 */
export function positionalArgs(spec: CliCommandSpec, parsed: ParsedArgs): string[] {
  const wanted = spec.arguments.length;
  if (spec.variadic === true) {
    if (parsed.positionals.length < wanted) {
      throw new UsageError(
        `${spec.name} needs ${spec.arguments.map((argument) => argument.name).join(" ")} (see pat-a-mat ${spec.name} --help)`,
      );
    }
    const fixed = parsed.positionals.slice(0, wanted - 1);
    return [...fixed, parsed.positionals.slice(wanted - 1).join(" ")];
  }
  if (parsed.positionals.length !== wanted) {
    throw new UsageError(
      wanted === 0
        ? `${spec.name} takes no arguments (see pat-a-mat ${spec.name} --help)`
        : `${spec.name} needs ${spec.arguments.map((argument) => argument.name).join(" ")} (see pat-a-mat ${spec.name} --help)`,
    );
  }
  return [...parsed.positionals];
}

/** The columns of an option list: `flag <value>` padded, then the description. */
function optionLines(options: readonly CliOption[]): string[] {
  const left = options.map((option) => (option.value === undefined ? option.flag : `${option.flag} ${option.value}`));
  const width = Math.max(...left.map((text) => text.length));
  return options.map((option, index) => `  ${(left[index] as string).padEnd(width + 2)}${option.description}`);
}

/** `pat-a-mat <command> --help`: one command, its arguments, its options and its notes. */
export function commandHelp(spec: CliCommandSpec): string {
  const lines: string[] = [`pat-a-mat ${spec.name}: ${spec.summary}`, "", "Usage:", `  ${spec.usage}`, ""];
  if (spec.arguments.length > 0) {
    const width = Math.max(...spec.arguments.map((argument) => argument.name.length));
    lines.push("Arguments:");
    for (const argument of spec.arguments) {
      lines.push(`  ${argument.name.padEnd(width + 2)}${argument.description}`);
    }
    lines.push("");
  }
  if (spec.options.length > 0) {
    lines.push(spec.name === "serve" ? "serve options:" : "Options:");
    lines.push(...optionLines(spec.options));
    lines.push("");
  }
  if (spec.daemon) {
    lines.push("Connection options:");
    lines.push(...optionLines(CONNECTION_OPTIONS));
    lines.push("");
  }
  if (spec.notes.length > 0) {
    lines.push("Notes:");
    for (const note of spec.notes) lines.push(`  ${note}`);
    lines.push("");
  }
  if (spec.daemon) {
    lines.push(
      "Exit codes: 0 success, 1 an API or other error (the daemon's error code and message go to stderr),",
      "2 a wrong command line.",
      "",
    );
  }
  return lines.join("\n").trimEnd();
}

/**
 * `pat-a-mat --help`: the whole command set, the `serve` options, the
 * connection options, the environment and the exit codes.
 */
export function topLevelHelp(
  commands: readonly CliCommandSpec[],
  serveOptions: readonly CliOption[],
  connectionOptions: readonly CliOption[],
  header: string,
): string {
  const synopsis = commands.map((spec) => spec.synopsis);
  const width = Math.max(...synopsis.map((text) => text.length));
  const lines: string[] = [
    header,
    "",
    "A software factory: one long-running Factory daemon per machine runs Agent Sessions in layered",
    "Sandboxes and serves the Dashboard and the REST API. `serve` is the daemon and `install-service`",
    "writes the systemd user unit or launchd agent that runs it; every other command is a thin client",
    "of that API and never calls a model or Podman itself.",
    "",
    "Usage:",
    "  pat-a-mat serve [options]      Run the Factory daemon (default command: `pat-a-mat` alone does this)",
    "  pat-a-mat <command> [options]  A client command against a running Factory (see Commands below)",
    "  pat-a-mat help [command]       Print this help, or one command's help",
    "  pat-a-mat --version            Print the version",
    "",
    "Commands:",
    ...commands.map(
      (spec, index) =>
        `  ${(synopsis[index] as string).padEnd(width + 2)}${spec.summary}`,
    ),
    "",
    "serve options:",
    ...optionLines(serveOptions),
    "",
    "Connection options (every command but serve):",
    ...optionLines(connectionOptions),
    "",
    "Environment:",
    "  PAT_A_MAT_HOME    Data directory, holding factory.db and the API token file",
    "  PAT_A_MAT_PORT    TCP port of the daemon, and the port the client commands default to",
    "  PAT_A_MAT_BIND    Bind address (loopback by default; opt in to LAN or Tailscale)",
    "  PAT_A_MAT_URL     Base URL of a running Factory for the client commands (default http://127.0.0.1:$PAT_A_MAT_PORT, else 8787)",
    "  PAT_A_MAT_TOKEN   Use this API token instead of the one in the data directory (for the daemon and the client commands)",
    "",
    "The API token is created on first run in <data dir>/token (mode 0600). The client commands read it",
    "from $PAT_A_MAT_TOKEN or that file — never from the command line, so it never shows up in `ps` and",
    "it is never printed. Every API request, the health check included, needs it:",
    '  curl -H "Authorization: Bearer $(cat <data dir>/token)" http://127.0.0.1:8787/api/health',
    "",
    "Exit codes:",
    "  0  success",
    "  1  an API or other error: the daemon's error code and message, an unreachable Factory, a missing",
    "     token, or a file that could not be read or written (the line goes to stderr)",
    "  2  a wrong command line: an unknown command or option, a missing or conflicting argument, a Workflow",
    "     this build does not have, or a Session id prefix that matches more than one Session",
    "",
    "Run `pat-a-mat <command> --help` for a command's arguments and options.",
  ];
  return lines.join("\n");
}
