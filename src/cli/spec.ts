/**
 * What every `pat-a-mat` command is and what it accepts.
 *
 * This table is the single source of truth for both the argument parser and
 * `--help`: the parser reads a command's options from it, the help text is
 * printed from it, and the tests iterate it — so an option cannot be added to
 * one and forgotten in the other.
 */

/** One command line option. */
export interface CliOption {
  /** The flag as it is typed, e.g. `--prompt`. */
  flag: string;
  /** The value's notation (`<text>`); absent when the flag is a switch. */
  value?: string;
  /** The option may be given more than once; every value is kept, in the order given. */
  repeatable?: boolean;
  description: string;
}

/** One positional argument of a command. */
export interface CliArgument {
  /** How it is written in the usage line and in the help, e.g. `<session>`. */
  name: string;
  description: string;
}

/** One `pat-a-mat` command. */
export interface CliCommandSpec {
  name: string;
  /** The one-line description of the command list in the top-level help. */
  summary: string;
  /** The short form of the command line, for the top-level command list. */
  synopsis: string;
  /** The full usage line (without the leading `Usage:`). */
  usage: string;
  arguments: readonly CliArgument[];
  options: readonly CliOption[];
  /**
   * The last positional argument takes every remaining argument, joined with
   * spaces (`message <session> <agent> <text>`).
   */
  variadic?: boolean;
  /** Extra help paragraphs, printed below the options. */
  notes: readonly string[];
  /** True for a command that talks to a running Factory and takes the connection options. */
  daemon: boolean;
}

/** The Session a client command acts on: an id, or an unambiguous prefix of one. */
const SESSION_ARGUMENT: CliArgument = {
  name: "<session>",
  description: "a Session id, or a prefix of one that matches exactly one Session",
};

/**
 * The options every client command takes: where and how it reaches the
 * Factory. `serve` does not take them (it *is* the Factory).
 *
 * There is deliberately **no** `--token` option: a token given on the command
 * line is readable by every process of the machine (`ps`). The token comes
 * from `PAT_A_MAT_TOKEN` or the owner-only token file of the data directory.
 */
export const CONNECTION_OPTIONS: readonly CliOption[] = [
  {
    flag: "--url",
    value: "<url>",
    description:
      "where the Factory is listening (default: $PAT_A_MAT_URL, else http://127.0.0.1:$PAT_A_MAT_PORT, else http://127.0.0.1:8787)",
  },
  {
    flag: "--home",
    value: "<dir>",
    description:
      "the data directory, to find the API token in it (default: $PAT_A_MAT_HOME, else ~/.local/share/pat-a-mat)",
  },
  {
    flag: "--json",
    description: "print one JSON document on stdout instead of the human lines",
  },
];

/** The `serve` options: the daemon's own, which are not the client's. */
export const SERVE_OPTIONS: readonly CliOption[] = [
  { flag: "--home", value: "<dir>", description: "Data directory (default: $PAT_A_MAT_HOME, else ~/.local/share/pat-a-mat)" },
  { flag: "--port", value: "<n>", description: "TCP port (default: $PAT_A_MAT_PORT, else 8787; 0 picks a free port)" },
  { flag: "--host", value: "<addr>", description: "Bind address (default: $PAT_A_MAT_BIND, else 127.0.0.1)" },
];

const COMMON_LAUNCH_NOTES: readonly string[] = [
  "launch stores the Session and returns at once: it prints the new Session's id and status and exits. Follow the Session with `pat-a-mat ls`, pause it with `pat-a-mat pause`, export its Sandbox with `pat-a-mat export`.",
  "The model is resolved by the daemon: it must name a Provider that is configured and has an API key (`GET /api/providers` in the Dashboard or the API). The built-in faux Provider `faux/m1` needs no key; its turns come from the JSON script in $PAT_A_MAT_FAUX_SCRIPT, so no real LLM is called.",
];

export const COMMANDS: readonly CliCommandSpec[] = [
  {
    name: "serve",
    summary: "Run the Factory daemon (default command)",
    synopsis: "serve [options]",
    usage: "pat-a-mat serve [options]",
    arguments: [],
    options: SERVE_OPTIONS,
    notes: [
      "serves the REST API on the address it binds to and, on the same origin, the Dashboard.",
      "The API token is created on first run in <data dir>/token (mode 0600); the daemon prints the path, never the value. Every API request, the health check included, needs it:",
      '  curl -H "Authorization: Bearer $(cat <data dir>/token)" http://127.0.0.1:8787/api/health',
    ],
    daemon: false,
  },
  {
    name: "launch",
    summary: "Launch a Session: prompt or prompt file, model, Workflow, Environment, Sandbox source",
    synopsis: "launch [options]",
    usage:
      "pat-a-mat launch (--prompt <text> | --prompt-file <file>) (--model <provider/model> | --project <id>) [options]",
    arguments: [],
    options: [
      { flag: "--prompt", value: "<text>", description: "the prompt: what the Session is asked to do" },
      { flag: "--prompt-file", value: "<file>", description: "read the prompt from a file (UTF-8) instead of --prompt" },
      {
        flag: "--model",
        value: "<provider/model>",
        description: "the model every Agent of the Session runs on, e.g. faux/m1 (required, unless --project has one)",
      },
      { flag: "--project", value: "<id>", description: "launch in this Project: its defaults fill in what the command line leaves out" },
      { flag: "--identity", value: "<id>", description: "the Git identity the Agents act as (default: the Project's)" },
      { flag: "--no-identity", description: "run without a Git identity, even when the Project has one" },
      { flag: "--workflow", value: "<name>", description: "the Workflow to run (default: the Project's, else multi-task with --epic, else one-shot; this build also has planned-one-shot, multi-task, planner and epic-issue)" },
      { flag: "--environment", value: "<id>", description: "the id of the Environment to run in (default: the Project's, else the built-in `default`)" },
      {
        flag: "--source",
        value: "<kind>",
        description: "the Sandbox's source: empty, clone, host-path or archive (default: a clone of the Project's repository, else empty)",
      },
      { flag: "--clone-url", value: "<url>", description: "source clone: the repository URL, file:// URL or local path to clone" },
      { flag: "--clone-branch", value: "<branch>", description: "source clone: the branch to clone (default: the repository's default branch)" },
      { flag: "--host-path", value: "<path>", description: "source host-path: an absolute host directory inside the Import roots" },
      {
        flag: "--archive",
        value: "<file>",
        description: "source archive: a tar archive (plain or gzip) to upload and use as the Sandbox's bottom Layer",
      },
      { flag: "--skill", value: "<name>", repeatable: true, description: "install a skill of the Skill library into /skills (repeatable)" },
      { flag: "--secret", value: "<name>", repeatable: true, description: "grant a Secret of the secrets file to the Session (repeatable)" },
      { flag: "--epic", value: "<slug>", description: "run an epic: the open issues of the GitHub label epic/<slug>, one Subagent and one pull request each (needs --project with a GitHub repository, and a Git identity)" },
      { flag: "--recipient", value: "<email>", repeatable: true, description: "email the Session's notifications to this address (repeatable; default: the Project's recipients, else the Operator's address)" },
      { flag: "--auto-approve", description: "skip waiting for the Operator's Final approval" },
    ],
    notes: [
      ...COMMON_LAUNCH_NOTES,
      "The Sandbox source: `--source empty` (the default) starts with an empty Sandbox; `--source clone --clone-url <url> [--clone-branch <b>]` clones a repository; `--source host-path --host-path <dir>` copies a host directory inside the Import roots; `--source archive --archive <file>` uploads the archive (POST /api/uploads) and unpacks it as the bottom Layer. Without --source the kind is taken from the flag given (--clone-url, --host-path or --archive); when none is, a launch with --project clones the Project's repository and any other starts empty.",
      "--project fills in what the command line does not name (model, Workflow, Environment, Git identity, recipients, Slot bindings, limits); its skills and Secrets are added to the ones given with --skill and --secret.",
      "--secret grants a Secret by NAME; the value never leaves the daemon (a grant injects it into the Session's tool execs as an environment variable).",
      "--epic runs an epic: `pat-a-mat launch --project <id> --epic <slug> --prompt <text>`. The Workflow is multi-task unless --workflow names another. The multi-task Workflow's orchestrator reads the epic's open issues and their blocked_by graph from the GitHub API, runs one Subagent per issue — one pull request each, bound until you merge it — and never merges anything itself. The daemon answers `invalid_request`, `identity_required`, `epic_not_found` or `github_api_error` when the epic cannot be run; print those codes.",
      "Prints `launched <session id>: status=<status> paused=<yes|no>`; with --json the whole Session record.",
    ],
    daemon: true,
  },
  {
    name: "ls",
    summary: "List Sessions",
    synopsis: "ls",
    usage: "pat-a-mat ls [--json]",
    arguments: [],
    options: [],
    notes: [
      "Lists every Session the Factory holds, newest first: its id, status, whether it is paused, its model, its estimated cost and tokens, and the first line of its prompt.",
      "A cost reads `unpriced` when the model has no price; `$0.000123 (+2 unpriced)` says that 2 more requests on that Session were made on a model with no price.",
      "Prints `no Sessions` when there are none. With --json, `{\"sessions\": [Session, ...]}` — the body of GET /api/sessions.",
    ],
    daemon: true,
  },
  {
    name: "show",
    summary: "Show one Session: its state, why it failed or paused, its Agents, Plan and pull requests",
    synopsis: "show <session>",
    usage: "pat-a-mat show <session>",
    arguments: [SESSION_ARGUMENT],
    options: [],
    notes: [
      "Prints one `<name>: <value>` line per fact, then its Agents, its Subagents, the tasks of its Plan and its pull requests and issues, and last why it failed or why the Factory paused it. A line whose value is nothing is left out.",
      "With --json, `{\"session\": Session, \"bindings\": [Binding, ...]}`.",
    ],
    daemon: true,
  },
  {
    name: "pause",
    summary: "Pause a Session: no Agent of it starts a new model request",
    synopsis: "pause <session>",
    usage: "pat-a-mat pause <session>",
    arguments: [SESSION_ARGUMENT],
    options: [],
    notes: [
      "A request that is already in flight finishes: pause does not abort a turn. Pausing a paused Session is a no-op; a Session that is over (completed, failed, aborted) is refused with invalid_state.",
      "Prints `paused <session id>: status=<status> paused=<yes|no>`; with --json the Session record.",
    ],
    daemon: true,
  },
  {
    name: "resume",
    summary: "Resume a paused Session; its Agents carry on where they stopped",
    synopsis: "resume <session>",
    usage: "pat-a-mat resume <session>",
    arguments: [SESSION_ARGUMENT],
    options: [],
    notes: [
      "Nothing is re-sent and no turn is repeated. Resuming a Session that is not paused is a no-op; an aborted Session can never be resumed (invalid_state).",
      "Prints `resumed <session id>: status=<status> paused=<yes|no>`; with --json the Session record.",
    ],
    daemon: true,
  },
  {
    name: "abort",
    summary: "Abort a Session for good",
    synopsis: "abort <session>",
    usage: "pat-a-mat abort <session>",
    arguments: [SESSION_ARGUMENT],
    options: [],
    notes: [
      "The run stops, its Containers are removed and no further model request is made; an abort while paused releases the pause. The answer comes once the run has settled. Aborting an aborted Session changes nothing; a completed or failed Session is refused with invalid_state.",
      "Prints `aborted <session id>: status=<status> paused=<yes|no>`; with --json the Session record.",
    ],
    daemon: true,
  },
  {
    name: "message",
    summary: "Send the Operator's message to one Agent of a Session",
    synopsis: "message <session> <agent> <text>",
    usage: 'pat-a-mat message <session> <agent> <text> ["<more text>" ...]',
    arguments: [
      SESSION_ARGUMENT,
      { name: "<agent>", description: "the Slot of the Agent to message, e.g. worker or reviewer" },
      {
        name: "<text>",
        description: "the message; every argument after the Slot is joined with spaces, so quoting is optional",
      },
    ],
    variadic: true,
    options: [],
    notes: [
      "The message is stored first and delivered when the Agent can take it: an Agent waiting at awaiting_final_approval wakes at once, one in a phase gets it before its next model request, and a paused Session delivers nothing until it is resumed.",
      "Prints `sent <message id> to <session id>/<slot>: delivered=<yes|no>` (`delivered=no` means the message is still pending); with --json the HumanMessage record.",
    ],
    daemon: true,
  },
  {
    name: "export",
    summary: "Download a Session's Sandbox as a tar archive",
    synopsis: "export <session> [--out <file>]",
    usage: "pat-a-mat export <session> [--out <file>]",
    arguments: [SESSION_ARGUMENT],
    options: [
      {
        flag: "--out",
        value: "<file>",
        description: "the file to write the archive to (default: pat-a-mat-<session id>.tar in the current directory)",
      },
    ],
    notes: [
      "The archive is the content of the Session's current Layer stack: the same archive an `archive` source accepts. Work that is still only in an Agent's Overlay is not part of it. An archived Sandbox has nothing to export (invalid_state).",
      "The archive's bytes are streamed straight to the file (they are never decoded as text) and their SHA-256 is checked against the X-Export-Sha256 header the daemon sends.",
      "Prints `exported <file>: <bytes> bytes, sha256 <hex>`; with --json `{\"sessionId\":…,\"file\":…,\"bytes\":…,\"sha256\":…}`.",
    ],
    daemon: true,
  },
  {
    name: "install-service",
    summary: "Write and enable the Factory's systemd user unit (Linux) or launchd agent (macOS)",
    synopsis: "install-service [options]",
    usage: "pat-a-mat install-service [options]",
    arguments: [],
    options: [
      {
        flag: "--home",
        value: "<dir>",
        description:
          "the data directory the service will use (default: $PAT_A_MAT_HOME, else $XDG_DATA_HOME/pat-a-mat, else ~/.local/share/pat-a-mat)",
      },
      {
        flag: "--platform",
        value: "<name>",
        description: "the service manager to generate for: linux (a systemd user unit) or darwin (a launchd agent); default: this machine's",
      },
      {
        flag: "--target-dir",
        value: "<dir>",
        description: "write the unit file into this directory instead of the service directory; never enables anything",
      },
      { flag: "--print", description: "print the unit or plist to stdout instead of writing it: nothing is written, nothing is enabled" },
      { flag: "--no-enable", description: "write the unit file but do not enable or start the service" },
    ],
    notes: [
      "Linux writes the systemd user unit to $XDG_CONFIG_HOME/systemd/user/pat-a-mat.service (default ~/.config/systemd/user/pat-a-mat.service) and then runs `systemctl --user daemon-reload` and `systemctl --user enable --now pat-a-mat.service`. macOS writes the launchd agent to ~/Library/LaunchAgents/dev.pat-a-mat.daemon.plist and runs `launchctl bootstrap gui/<uid> <plist>`. Both are per-user locations: nothing needs root, and this command never runs as root.",
      "The unit and the plist run `pat-a-mat serve` with the data directory pinned in their environment (PAT_A_MAT_HOME), so the service serves the data directory the command was given. Neither file holds the API token or a Secret: they name paths only.",
      "When the service manager cannot be reached (no systemd user session, for example) the file stays written and the exact commands to enable it are printed to stderr; the command still exits 0.",
      "Exit codes: 0 the file was written (or printed), 1 a file could not be written, 2 a wrong command line.",
    ],
    daemon: false,
  },
  {
    name: "help",
    summary: "Print this help, or one command's help: pat-a-mat help <command>",
    synopsis: "help [command]",
    usage: "pat-a-mat help [command]",
    arguments: [
      {
        name: "<command>",
        description:
          "the command whose help to print (serve, launch, ls, show, pause, resume, abort, message, export, install-service, help)",
      },
    ],
    options: [],
    notes: ["Without a command, `pat-a-mat help` prints the same text as `pat-a-mat --help`."],
    daemon: false,
  },
];

/** The connection options of a command: the daemon's commands take them, `serve` does not. */
export function optionsOf(spec: CliCommandSpec): readonly CliOption[] {
  return spec.daemon ? [...spec.options, ...CONNECTION_OPTIONS] : spec.options;
}

/** One command's spec, by name, or undefined when there is no such command. */
export function findCommand(name: string): CliCommandSpec | undefined {
  return COMMANDS.find((spec) => spec.name === name);
}
