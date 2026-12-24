import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolveBaseUrl, resolveToken } from "../src/cli/client.ts";
import { formatCost, exportFileName, promptExcerpt } from "../src/cli/commands.ts";
import { parseArgs, positionalArgs } from "../src/cli/parse.ts";
import { COMMANDS, CONNECTION_OPTIONS, findCommand, optionsOf } from "../src/cli/spec.ts";
import { defaultHome, resolvePaths } from "../src/daemon/paths.ts";
import { WORKFLOW_NAMES } from "../src/schema.ts";
import { CLI, REPO_ROOT } from "./helpers/daemon.ts";

const PACKAGE_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, timeout: 20_000 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

test("pat-a-mat --help explains serve and the token", async () => {
  const { code, stdout } = await runCli(["--help"]);
  assert.equal(code, 0);
  assert.match(stdout, /Usage:\n\s+pat-a-mat serve/);
  assert.match(stdout, /--home <dir>/);
  assert.match(stdout, /--port <n>/);
  assert.match(stdout, /--host <addr>/);
  assert.match(stdout, /PAT_A_MAT_HOME/);
  assert.match(stdout, /Authorization: Bearer/);
});

test("pat-a-mat --version prints the package version", async () => {
  const { code, stdout } = await runCli(["--version"]);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), PACKAGE_VERSION);
});

test("serve --help prints the usage without starting a daemon", async () => {
  const { code, stdout } = await runCli(["serve", "--help"]);
  assert.equal(code, 0);
  assert.match(stdout, /serve options:/);
});

test("an unknown command fails with exit code 2 and prints the usage", async () => {
  const { code, stderr } = await runCli(["frobnicate"]);
  assert.equal(code, 2);
  assert.match(stderr, /unknown command: frobnicate/);
  assert.match(stderr, /Usage:/);
});

test("an invalid port is refused", async () => {
  const { code, stderr } = await runCli(["serve", "--port", "seventy"]);
  assert.equal(code, 2);
  assert.match(stderr, /invalid port: seventy/);
});

// ---------------------------------------------------------------------------
// The command table and `--help` (ticket 16)
// ---------------------------------------------------------------------------

/** The commands this build documents: a new one cannot be added without saying so here. */
const DOCUMENTED_COMMANDS = [
  "serve",
  "launch",
  "ls",
  "show",
  "pause",
  "resume",
  "abort",
  "message",
  "export",
  "install-service",
  "help",
];

test("the command table is the documented command set, and every command has a spec", () => {
  assert.deepEqual(
    COMMANDS.map((spec) => spec.name),
    DOCUMENTED_COMMANDS,
    "every documented command has a spec (and nothing undocumented is in the table)",
  );
  for (const spec of COMMANDS) {
    assert.ok(spec.summary.length > 10, `${spec.name} has a one-line description`);
    assert.ok(spec.synopsis.startsWith(spec.name), `${spec.name}'s synopsis starts with its name`);
    assert.ok(spec.usage.startsWith("pat-a-mat "), `${spec.name}'s usage line starts with pat-a-mat`);
    for (const argument of spec.arguments) {
      assert.match(argument.name, /^<[a-z]+>$/, `${spec.name}: an argument is written <name>`);
      assert.ok(argument.description.length > 5, `${spec.name}: ${argument.name} is described`);
    }
    const flags = new Set<string>();
    for (const option of optionsOf(spec)) {
      assert.ok(option.flag.startsWith("--"), `${spec.name}: ${option.flag} is a long flag`);
      assert.ok(!flags.has(option.flag), `${spec.name}: ${option.flag} is documented once`);
      flags.add(option.flag);
      assert.ok(option.description.length > 5, `${spec.name}: ${option.flag} is described`);
      if (option.value !== undefined) assert.match(option.value, /^<[a-z/_-]+>$/, `${spec.name}: ${option.flag} names its value`);
    }
  }
  // The client commands take the connection options; `serve` does not.
  for (const spec of COMMANDS) {
    const flags = optionsOf(spec).map((option) => option.flag);
    if (spec.daemon) {
      for (const option of CONNECTION_OPTIONS) {
        assert.ok(flags.includes(option.flag), `${spec.name} takes the connection option ${option.flag}`);
      }
    }
    assert.equal(flags.includes("--url"), spec.daemon, `${spec.name}: --url is a connection option`);
    assert.equal(flags.includes("--json"), spec.daemon, `${spec.name}: --json is a connection option`);
  }
  // No `--token`: the token never goes on a command line (it would show in `ps`).
  for (const spec of COMMANDS) {
    assert.equal(
      optionsOf(spec).some((option) => option.flag === "--token"),
      false,
      `${spec.name} takes no --token option`,
    );
  }
});

test("pat-a-mat --help lists every command, its usage and its description", async () => {
  const { code, stdout } = await runCli(["--help"]);
  assert.equal(code, 0);
  const commands = stdout.slice(stdout.indexOf("\nCommands:\n"), stdout.indexOf("\nserve options:\n"));
  for (const spec of COMMANDS) {
    assert.ok(commands.includes(`  ${spec.synopsis}`), `the command list shows \`${spec.synopsis}\``);
    assert.ok(commands.includes(spec.summary), `the command list describes ${spec.name}`);
  }
  for (const option of [...optionsOf(findCommand("serve")!), ...CONNECTION_OPTIONS]) {
    const shown = option.value === undefined ? option.flag : `${option.flag} ${option.value}`;
    assert.ok(stdout.includes(shown), `the top-level help documents ${shown}`);
  }
  assert.match(stdout, /Exit codes:/);
  assert.match(stdout, /never from the command line/);
});

test("pat-a-mat <command> --help documents every argument, option and option description", async () => {
  for (const spec of COMMANDS) {
    const { code, stdout } = await runCli([spec.name, "--help"]);
    assert.equal(code, 0, `${spec.name} --help exits 0`);
    assert.ok(stdout.includes(spec.usage), `${spec.name} --help shows its usage line`);
    assert.ok(stdout.includes(spec.summary), `${spec.name} --help shows its summary`);
    for (const argument of spec.arguments) {
      assert.ok(stdout.includes(argument.name), `${spec.name} --help lists the argument ${argument.name}`);
      assert.ok(stdout.includes(argument.description), `${spec.name} --help describes ${argument.name}`);
    }
    for (const option of optionsOf(spec)) {
      const shown = option.value === undefined ? option.flag : `${option.flag} ${option.value}`;
      assert.ok(stdout.includes(shown), `${spec.name} --help lists ${shown}`);
      assert.ok(stdout.includes(option.description), `${spec.name} --help describes ${option.flag}`);
    }
    for (const note of spec.notes) assert.ok(stdout.includes(note.slice(0, 40)), `${spec.name} --help shows its notes`);
    assert.equal(stdout.includes("--token"), false, `${spec.name} --help offers no --token option`);
  }
});

test("pat-a-mat help <command> prints that command's help, and an unknown command is refused", async () => {
  for (const spec of COMMANDS) {
    const direct = await runCli([spec.name, "--help"]);
    const viaHelp = await runCli(["help", spec.name]);
    assert.equal(viaHelp.code, 0, `help ${spec.name}: ${viaHelp.stderr}`);
    assert.equal(viaHelp.stdout, direct.stdout, `help ${spec.name} prints the same text as ${spec.name} --help`);
  }
  const plain = await runCli(["help"]);
  const flag = await runCli(["--help"]);
  assert.equal(plain.stdout, flag.stdout, "`pat-a-mat help` is `pat-a-mat --help`");
  const unknown = await runCli(["help", "frobnicate"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown command: frobnicate/);
});

// ---------------------------------------------------------------------------
// Argument parsing (no daemon): the shape of the command line is checked first
// ---------------------------------------------------------------------------

test("an option takes its value inline (=) or as the next argument, and repeatable options keep every value", () => {
  const spec = findCommand("launch")!;
  const parsed = parseArgs(spec, [
    "--prompt=hello world",
    "--model",
    "faux/m1",
    "--skill",
    "one",
    "--skill=two",
    "--auto-approve",
  ]);
  assert.deepEqual(parsed.values.get("--prompt"), ["hello world"]);
  assert.deepEqual(parsed.values.get("--model"), ["faux/m1"]);
  assert.deepEqual(parsed.values.get("--skill"), ["one", "two"]);
  assert.equal(parsed.flags.has("--auto-approve"), true);
  assert.equal(parsed.positionals.length, 0);

  // A value that looks like a flag is still the value of its option.
  const dashed = parseArgs(spec, ["--prompt", "--model"]);
  assert.deepEqual(dashed.values.get("--prompt"), ["--model"]);

  // `--` ends the options: what follows is positional.
  const message = findCommand("message")!;
  const withDashDash = parseArgs(message, ["ses_x", "worker", "--", "--not-an-option", "either"]);
  assert.deepEqual(positionalArgs(message, withDashDash), ["ses_x", "worker", "--not-an-option either"]);
});

test("a wrong command line is a usage error: exit code 2 and a message on stderr", async () => {
  const cases: Array<[string[], RegExp]> = [
    [["ls", "--frobnicate"], /unknown option for ls: --frobnicate/],
    [["ls", "extra"], /ls takes no arguments/],
    [["ls", "--json=yes"], /--json takes no value/],
    [["launch", "--prompt"], /--prompt needs a value: --prompt <text>/],
    [["launch", "--prompt", "a", "--prompt", "b", "--model", "faux/m1"], /--prompt was given more than once/],
    [["launch", "--model", "faux/m1"], /launch needs a prompt: --prompt <text> or --prompt-file <file>/],
    [["launch", "--prompt", "a", "--prompt-file", "b", "--model", "faux/m1"], /not both/],
    [["launch", "--prompt", "", "--model", "faux/m1"], /--prompt must not be empty/],
    [["launch", "--prompt", "a"], /launch needs --model <provider\/model>/],
    [["launch", "--prompt", "a", "--model", "faux/m1", "--workflow", "best-of-n"], /unknown Workflow: best-of-n/],
    [["launch", "--prompt", "a", "--model", "faux/m1", "--epic"], /--epic needs a value: --epic <slug>/],
    [["launch", "--prompt", "a", "--model", "faux/m1", "--source", "carrier-pigeon"], /unknown --source kind/],
    [["launch", "--prompt", "a", "--model", "faux/m1", "--source", "clone"], /--source clone needs --clone-url/],
    [["launch", "--prompt", "a", "--model", "faux/m1", "--source", "host-path"], /--source host-path needs --host-path/],
    [["launch", "--prompt", "a", "--model", "faux/m1", "--source", "archive"], /--source archive needs --archive/],
    [
      ["launch", "--prompt", "a", "--model", "faux/m1", "--source", "empty", "--archive", "x.tar"],
      /--archive does not go with --source empty/,
    ],
    [
      ["launch", "--prompt", "a", "--model", "faux/m1", "--host-path", "/tmp", "--clone-url", "x"],
      /--host-path does not go with --source clone/,
    ],
    [["message", "ses_x", "worker"], /message needs <session> <agent> <text>/],
    [["message", "ses_x", "worker", "   "], /the message text is empty/],
    [["launch", "--prompt", "a", "--project", ""], /--project must not be empty/],
    [["launch", "--prompt", "a", "--project", "p", "--identity", "bot", "--no-identity"], /--no-identity, not both/],
    [["launch", "--prompt", "a", "--project", "p", "--clone-branch", "b"], /--clone-branch needs --clone-url/],
    [["show"], /show needs <session>/],
    [["pause"], /pause needs <session>/],
    [["export", "ses_x", "ses_y"], /export needs <session>/],
  ];
  for (const [args, expected] of cases) {
    // No token, no daemon: the shape of the command line is checked first.
    const { code, stdout, stderr } = await runCli(args);
    assert.equal(code, 2, `pat-a-mat ${args.join(" ")}: ${stderr}`);
    assert.match(stderr, expected, `pat-a-mat ${args.join(" ")}`);
    assert.match(stderr, /Usage: pat-a-mat /, "a usage error repeats the usage line");
    assert.equal(stdout, "", "nothing on stdout for a usage error");
  }
});

test("every Workflow name the CLI accepts is one the API schema knows", () => {
  assert.deepEqual([...WORKFLOW_NAMES], ["one-shot", "planned-one-shot", "multi-task", "planner", "epic-issue"]);
  for (const name of WORKFLOW_NAMES) assert.equal(typeof name, "string");
});

test("every documented option of the client commands is exercised in the tests", () => {
  // The flag has to appear in a test, not only in the help: the help tests
  // iterate the command table, so they would pass for an untested flag.
  // (`serve`'s own --home/--port/--host are the daemon's: they are exercised by
  // the daemon tests and by ticket 02's help test.)
  const testDir = path.join(REPO_ROOT, "test");
  const sources = fs
    .readdirSync(testDir)
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => fs.readFileSync(path.join(testDir, name), "utf8"))
    .join("\n");
  for (const spec of COMMANDS.filter((command) => command.daemon)) {
    for (const option of optionsOf(spec)) {
      assert.ok(sources.includes(`"${option.flag}"`), `${spec.name}'s ${option.flag} is exercised by a test`);
    }
  }
});

// ---------------------------------------------------------------------------
// The connection: URL and token resolution, with the token never in argv
// ---------------------------------------------------------------------------

test("the base URL comes from --url, then PAT_A_MAT_URL, then the port, then the default", () => {
  assert.equal(resolveBaseUrl(undefined, {}), "http://127.0.0.1:8787");
  assert.equal(resolveBaseUrl(undefined, { PAT_A_MAT_PORT: "9123" }), "http://127.0.0.1:9123");
  assert.equal(resolveBaseUrl(undefined, { PAT_A_MAT_URL: "http://127.0.0.1:7000/" }), "http://127.0.0.1:7000");
  assert.equal(resolveBaseUrl("http://10.0.0.2:8787", { PAT_A_MAT_URL: "http://127.0.0.1:7000" }), "http://10.0.0.2:8787");
  assert.equal(resolveBaseUrl("127.0.0.1:9999", {}), "http://127.0.0.1:9999", "a URL without a scheme gets http://");
  assert.throws(() => resolveBaseUrl("ftp://example.invalid", {}), /not a usable --url/);
  assert.throws(() => resolveBaseUrl("http://", {}), /not a usable --url/);
});

test("the token comes from PAT_A_MAT_TOKEN, else the token file of the data directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-cli-unit-"));
  try {
    const home = path.join(dir, "home");
    fs.mkdirSync(home, { recursive: true });
    const tokenPath = resolvePaths(home).token;
    fs.writeFileSync(tokenPath, "token-from-the-file\n", { mode: 0o600 });

    assert.equal(resolveToken(home, {}), "token-from-the-file", "the token file is read and trimmed");
    assert.equal(resolveToken(home, { PAT_A_MAT_TOKEN: "from-the-env" }), "from-the-env", "the environment wins");
    assert.equal(resolveToken(home, { PAT_A_MAT_TOKEN: "   " }), "token-from-the-file", "a blank variable is ignored");

    const emptyHome = path.join(dir, "empty-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    assert.throws(() => resolveToken(emptyHome, {}), /no API token: set PAT_A_MAT_TOKEN/);
    fs.writeFileSync(resolvePaths(emptyHome).token, "\n");
    assert.throws(() => resolveToken(emptyHome, {}), /is empty: set PAT_A_MAT_TOKEN/);

    assert.equal(defaultHome({ XDG_DATA_HOME: "/x/data" }), path.join("/x/data", "pat-a-mat"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

test("a cost reads as dollars, `unpriced`, or dollars with the unpriced count", () => {
  const usage = (over: Partial<{ requests: number; unpricedRequests: number; costMicros: number }>) => ({
    requests: 0,
    unpricedRequests: 0,
    costMicros: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...over,
  });
  assert.equal(formatCost(usage({ requests: 0 })), "-");
  assert.equal(formatCost(usage({ requests: 3, unpricedRequests: 3 })), "unpriced");
  assert.equal(formatCost(usage({ requests: 3, costMicros: 1234 })), "$0.001234");
  assert.equal(
    formatCost(usage({ requests: 3, unpricedRequests: 1, costMicros: 250_000 })),
    "$0.250000 (+1 unpriced)",
  );
});

test("the prompt column is the prompt's first line, collapsed and cut, and the export name is sanitised", () => {
  assert.equal(promptExcerpt("Write notes.txt\nand more\n"), "Write notes.txt");
  assert.equal(promptExcerpt("\n\n  spaced   out\tprompt  \nsecond"), "spaced out prompt");
  const long = promptExcerpt("x".repeat(100));
  assert.equal(long.length, 60);
  assert.ok(long.endsWith("…"));
  assert.equal(exportFileName("ses_ab12cd34ef56"), "pat-a-mat-ses_ab12cd34ef56.tar");
  assert.equal(exportFileName("ses/../evil id"), "pat-a-mat-ses_.._evil_id.tar", "no path separator survives the id");
});
