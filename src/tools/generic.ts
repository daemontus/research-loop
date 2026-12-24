/**
 * The generic tools every Agent gets: `bash`, `read_file`, `list_dir`,
 * `grep`, `write_file`, `edit_file` and `read_image`.
 *
 * Every tool call executes inside the Agent's Container, in one `podman exec`
 * (`bash` runs a fresh login shell in a remembered working directory; the
 * file tools run `cat`/`ls`/`mkdir` there; `edit_file` takes two execs). Paths are confined to the
 * Container view: `/sandbox` (the worker's Overlay view or a reviewer's fresh
 * Review view) and the Agent's own `/scratch`; a reviewer's Container also
 * exposes its persistent Notes at `/notes`.
 */
import path from "node:path";
import { Type } from "typebox";

import { HELPERS_MOUNT, type Container, type ExecOptions, type ExecResult } from "../container/types.ts";
import {
  DEFAULT_GREP_RESULTS,
  MAX_GREP_RESULTS,
  formatMatches,
  matchLimit,
  parseRipgrepJson,
  ripgrepArgs,
  walkGrep,
  type GrepRequest,
} from "./grep.ts";
import { DEFAULT_READ_LINES, MAX_TOOL_OUTPUT, formatLineRange, truncateMiddle } from "./output.ts";
import { SKILLS_DIR, agentRoots, resolveAgentPath, type AgentPath } from "./paths.ts";
import { withRedaction } from "./jobs.ts";
import { defineTool, textResult, type ToolResultBody } from "./tool.ts";
import { Redactor } from "../secrets/redact.ts";
import type { AgentTool } from "@earendil-works/pi-agent-core";

/** Most bytes `read_file` will pull out of a Container. */
export const MAX_READ_BYTES = 8 * 1024 * 1024;
/** Largest image `read_image` will load: the 5 MB Providers accept, less the third base64 adds. */
export const MAX_IMAGE_BYTES = 3_750_000;
/** The type an image's first bytes say it has, or null. */
function imageTypeOf(head: Buffer): string | null {
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (/^GIF8[79]a/.test(head.toString("latin1"))) return "image/gif";
  if (/^RIFF[^]{4}WEBP/.test(head.toString("latin1"))) return "image/webp";
  return null;
}

/** How long `bash` runs when the Agent does not say: enough for an ordinary build. */
export const DEFAULT_BASH_TIMEOUT_MS = 600_000;
/** Largest image `read_image` accepts, by extension. */
export const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * One exec of a Factory command that is **idempotent** — a `stat`, a read, or
 * writing the same bytes again. Podman under heavy host load has returned exit
 * code 1 with **no output at all** for an exec whose command really ran and
 * really failed (`R3`): the exit code came back, the shell's own error message
 * did not, and the Agent saw only "exit code 1" instead of (for instance) the
 * read-only mount's "Read-only file system". For the Factory's own file
 * operations — all of them idempotent — such a silent failure is run once
 * more, so the Agent gets the real result. Never use this for `bash`: an
 * Agent's command may have side effects and must run exactly once.
 */
async function execFile(
  container: Container,
  argv: string[],
  options: ExecOptions = {},
  isSilent: (result: ExecResult) => boolean = isSilentFailure,
): Promise<ExecResult> {
  const first = await container.exec(argv, options);
  if (!isSilent(first)) return first;
  return await container.exec(argv, options);
}

/** A non-zero exec that came back with no stdout and no stderr: only an exit code survived. */
function isSilentFailure(result: ExecResult): boolean {
  return (
    result.exitCode === 1 &&
    !result.timedOut &&
    !result.aborted &&
    result.spawnError === null &&
    result.stdout.length === 0 &&
    result.stderr.trim() === ""
  );
}

/** What a path is inside the Container, and what the command run on it there gave. */
interface Look {
  exists: boolean;
  isDirectory: boolean;
  isFile: boolean;
  size: number;
  /** True when grep's command could not run because ripgrep does not. */
  noRipgrep: boolean;
  /** The command's result; its stdout is only what the command wrote. */
  result: ExecResult;
}

/**
 * Say what `$1` is on the first line, then run the action on it, so that a file
 * tool needs one exec. The image is only sure to have bash and coreutils. `$2`
 * is the largest file to pass on; the rest are ripgrep's arguments.
 */
const LOOK_SCRIPT = [
  '[ -e "$1" ] || exit 2',
  'if [ -d "$1" ]; then kind=d; elif [ -f "$1" ]; then kind=f; else kind=o; fi',
  'size=0; if [ $kind = f ]; then size=$({ wc -c < "$1"; } 2>/dev/null) || size=0; fi',
].join("\n");

const LOOK_ACTIONS = {
  read: 'echo $kind $size; if [ $kind = f ] && [ $size -le "$2" ]; then exec cat -- "$1"; fi',
  base64: 'echo $kind $size; if [ $kind = f ] && [ $size -le "$2" ]; then exec base64 -w0 -- "$1"; fi',
  list: 'echo $kind $size; if [ $kind = d ]; then exec ls -1 -A -p -- "$1"; fi',
  // An `rg` that is on the PATH but cannot start (a missing library) counts as none.
  grep: `PATH=${HELPERS_MOUNT}:$PATH; ` + 'rg --version >/dev/null 2>&1 || { echo $kind $size no-rg; exit 0; }; echo $kind $size; shift 2; exec rg "$@"',
  none: "echo $kind $size",
} as const;

async function look(
  container: Container,
  containerPath: string,
  action: keyof typeof LOOK_ACTIONS,
  options: { maxBytes?: number; args?: readonly string[]; signal?: AbortSignal } = {},
): Promise<Look> {
  const maxBytes = options.maxBytes ?? 0;
  const script = `${LOOK_SCRIPT}\n${LOOK_ACTIONS[action]}`;
  const argv = ["bash", "-c", script, "pat-a-mat", containerPath, String(maxBytes), ...(options.args ?? [])];
  const execOptions: ExecOptions = {
    // base64 is a third larger than the file.
    ...(maxBytes === 0 ? {} : { maxOutputBytes: maxBytes * 2 }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const result = await execFile(container, argv, execOptions, (first) => {
    // ripgrep exits 1 without a word when nothing matches.
    if (action === "grep") return isSilentFailure(first);
    return isSilentFailure({ ...first, stdout: first.stdout.subarray(first.stdout.indexOf(10) + 1) });
  });
  const newline = result.stdout.indexOf(10);
  if (newline === -1) {
    if (result.exitCode === 2) {
      return { exists: false, isDirectory: false, isFile: false, size: 0, noRipgrep: false, result };
    }
    throw new Error(`could not inspect ${containerPath}: ${failureText(result)}`);
  }
  const [kind, size, ripgrep] = result.stdout.subarray(0, newline).toString("utf8").trim().split(/\s+/);
  return {
    exists: true,
    isDirectory: kind === "d",
    isFile: kind === "f",
    size: Number.parseInt(size ?? "0", 10) || 0,
    noRipgrep: ripgrep === "no-rg",
    result: { ...result, stdout: result.stdout.subarray(newline + 1) },
  };
}

/** A short description of a failed exec, without podman's own warnings. */
export function failureText(result: { exitCode: number | null; stderr: string; timedOut: boolean; spawnError: string | null }): string {
  if (result.spawnError !== null) return result.spawnError;
  if (result.timedOut) return "the command timed out";
  const stderr = result.stderr
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.includes("level=warning"))
    .join("\n")
    .trim();
  return stderr === "" ? `exit code ${String(result.exitCode)}` : stderr;
}

/** Run `mkdir -p $(dirname path) && cat > path` inside the Container. */
async function writeInContainer(
  container: Container,
  containerPath: string,
  content: string,
  signal?: AbortSignal,
): Promise<void> {
  const sandbox = "pat-a-mat";
  const script = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
  const result = await execFile(container, ["bash", "-c", script, sandbox, containerPath], {
    stdin: content,
    ...(signal === undefined ? {} : { signal }),
  });
  if (result.exitCode !== 0) throw new Error(failureText(result));
}

/** The bytes a `read` look got, or an error saying why it got none. */
function contentOf(info: Look): Buffer {
  if (info.result.exitCode !== 0) throw new Error(failureText(info.result));
  return info.result.stdout;
}

/** 1-based line numbers at which each occurrence of `needle` starts. */
function occurrenceLines(content: string, needle: string): number[] {
  const lines: number[] = [];
  let line = 1;
  let scanned = 0;
  for (let index = content.indexOf(needle); index !== -1; index = content.indexOf(needle, index + needle.length)) {
    for (let position = scanned; position < index; position += 1) {
      if (content.charCodeAt(position) === 10) line += 1;
    }
    scanned = index;
    lines.push(line);
  }
  return lines;
}

function lineList(lines: number[], max = 10): string {
  const shown = lines.slice(0, max).join(", ");
  return lines.length > max ? `${shown}, ... (${lines.length} in total)` : shown;
}

/**
 * Why `oldString` did not match, with where to look: a match that differs
 * only in whitespace or indentation, else the lines holding its first line.
 */
function explainNoMatch(content: string, oldString: string, display: string): string {
  const normalize = (value: string): string => value.trim().replace(/\s+/g, " ");
  const fileLines = content.split("\n").map(normalize);
  const want = oldString.split("\n").map(normalize);
  while (want.length > 0 && want[0] === "") want.shift();
  while (want.length > 0 && want[want.length - 1] === "") want.pop();
  const hint =
    "Re-read that part with read_file (offset/limit) and copy the text exactly, without the line-number prefix.";
  if (want.length === 0) return `oldString not found in ${display} (it is only whitespace)`;
  const fuzzy: number[] = [];
  for (let index = 0; index + want.length <= fileLines.length; index += 1) {
    if (want.every((line, offset) => fileLines[index + offset] === line)) fuzzy.push(index + 1);
  }
  if (fuzzy.length > 0) {
    const span = (start: number): string => (want.length > 1 ? `${start}-${start + want.length - 1}` : String(start));
    return (
      `oldString not found exactly in ${display}, but it matches line${want.length > 1 ? "s" : ""} ` +
      `${fuzzy.slice(0, 5).map(span).join(", ")} if whitespace/indentation is ignored. ${hint}`
    );
  }
  const first = want[0] ?? "";
  const hits = fileLines.map((line, index) => (line !== "" && line.includes(first) ? index + 1 : 0)).filter((n) => n > 0);
  if (hits.length > 0) {
    return (
      `oldString not found in ${display}. Its first line (${JSON.stringify(first.slice(0, 80))}) ` +
      `appears at line${hits.length > 1 ? "s" : ""} ${lineList(hits)}; a later line differs. ${hint}`
    );
  }
  return `oldString not found in ${display}, and its first line appears nowhere in the file. ${hint}`;
}

/** Options for building the generic tools of one Agent. */
export interface GenericToolsOptions {
  container: Container;
  /** Whether the model can read images (default true). */
  supportsImage?: boolean;
  /** Where the tools report what they did. */
  log?: (line: string) => void;
  /**
   * The redactor of the Secrets granted to the Session, resolved for each tool
   * call (a value replaced or a Secret deleted applies to the next call).
   * Absent when the Session has no grants.
   */
  redact?: () => Redactor;
  /**
   * Starts a background Job (ticket 24): given the command and the working
   * directory, returns the text the model gets back — the Job's id and its log
   * path. When it is absent `bash` has no `background` parameter and every
   * command runs in the foreground.
   */
  background?: (input: { command: string; cwd: string }) => Promise<string>;
}

/**
 * Build the generic tools for one Agent. The remembered working directory and
 * the `rg` probe belong to this Agent's Container, so they live here.
 */
export function makeGenericTools(options: GenericToolsOptions): AgentTool[] {
  const { container } = options;
  const startBackground = options.background;
  const log = options.log ?? (() => {});
  const supportsImage = options.supportsImage ?? true;
  // The Secrets granted to the Session, as they are right now.
  const redactor = (): Redactor => options.redact?.() ?? Redactor.none;
  // The Container's view is read on every call: a reviewer gets a fresh view
  // directory for each review round.
  const rootsText = () => {
    const roots = agentRoots(container.view);
    return `${roots.slice(0, -1).join(", ")} or ${roots[roots.length - 1] as string}`;
  };
  // The remembered working directory of `bash`. The calls of one turn run in
  // parallel (ticket 23) and start in call order, so each call reads this once
  // when it starts (a `cwd` parameter updates it then) and its own exec runs
  // in that directory; the last call of the turn, in call order, that names
  // `cwd` is what later turns remember.
  let cwd = "/sandbox";
  let ripgrepLogged = false;

  const resolve = (input: string | undefined): AgentPath => resolveAgentPath(container.view, input);

  /** `/skills` is mounted read-only: a mutating tool refuses it with a clear error. */
  const refuseSkillsWrite = (resolved: AgentPath, input: string | undefined): void => {
    if (resolved.root !== SKILLS_DIR) return;
    throw new Error(
      `${input ?? resolved.container} is in ${SKILLS_DIR}, the Session's read-only skill view: it cannot be written, ` +
        "edited or deleted. Copy what you need into /sandbox or /scratch instead.",
    );
  };

  const tools: AgentTool[] = [];

  tools.push(
    defineTool({
      name: "bash",
      label: "Bash",
      description:
        "Run a shell command in the Container. It is a fresh login shell each time, in the working " +
        "directory remembered from the last call that set `cwd` (it starts at /sandbox and stays where " +
        "you last put it, so `cd` inside a command does not persist). When you make several bash calls " +
        "in one turn they run at the same time: each runs in the directory remembered when it starts, " +
        "and the last call (in the order you wrote them) that sets `cwd` is the one remembered after. " +
        "Use it for installing tools, building, running tests, git, downloading files and inspecting " +
        "output. Output is capped." +
        (startBackground === undefined
          ? ""
          : " With `background: true` the command becomes a background Job: the call returns at once with the " +
            "Job's id, the command's output goes to a log in your scratch space, and a message arrives when it " +
            "finishes (job_status, job_output and job_kill manage it).") +
        ` The tools' view is ${rootsText()}.`,
      parameters: Type.Object({
        command: Type.String({ description: "The shell command to run." }),
        cwd: Type.Optional(
          Type.String({
            description: `Working directory for this call, inside ${rootsText()}; also remembered for later bash calls.`,
          }),
        ),
        timeoutMs: Type.Optional(
          Type.Number({ description: `Optional timeout in milliseconds (default ${DEFAULT_BASH_TIMEOUT_MS}).` }),
        ),
        ...(startBackground === undefined
          ? {}
          : {
              background: Type.Optional(
                Type.Boolean({
                  description:
                    "Run the command as a background Job: this call returns at once with the Job's id, its " +
                    "output goes to /scratch/jobs/<id>.log, and you get a message when it finishes. `timeoutMs` " +
                    "does not apply to a background Job.",
                }),
              ),
            }),
      }),
      execute: async (params, context): Promise<ToolResultBody> => {
        // Read once, when the call starts: a `cwd` parameter moves this call
        // and the remembered directory from here on; without one the call
        // starts in the directory remembered now.
        const requested = params.cwd !== undefined && params.cwd.trim() !== "" ? resolve(params.cwd).container : cwd;
        cwd = requested;
        // A background Job starts in the same directory and returns at once
        // (ticket 24): the command runs detached in the Container and reports
        // back when it ends.
        if (params.background === true && startBackground !== undefined) {
          return textResult(await startBackground({ command: params.command, cwd: requested }));
        }
        const timeoutMs = Math.max(1, Math.floor(params.timeoutMs ?? DEFAULT_BASH_TIMEOUT_MS));
        const result = await container.exec(["bash", "-lc", params.command], {
          cwd: requested,
          timeoutMs,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        });
        const redact = redactor();
        // Redaction comes before any cut: the runtime's own byte cap can split a
        // value, and `truncateMiddle` would otherwise keep half of one.
        let stdout = result.stdout.toString("utf8");
        let stderr = result.stderr;
        if (result.truncated) {
          stdout = redact.capped(stdout);
          stderr = redact.capped(stderr);
        }
        const combined = redact.text([stdout, stderr].filter((part) => part !== "").join("\n"));
        const body = truncateMiddle(combined);
        if (result.aborted) return textResult(truncateMiddle(["command aborted", body].filter(Boolean).join("\n")));
        if (result.exitCode === 0 && !result.timedOut && !result.truncated) return textResult(body || "(no output)");
        const header = result.timedOut
          ? `command timed out after ${timeoutMs}ms and was stopped, with everything it started. For a longer command ` +
            (startBackground === undefined
              ? "pass a larger `timeoutMs`"
              : "use `background: true` (no timeout; you get a message when it ends) or pass a larger `timeoutMs`")
          : result.truncated
            ? "command produced too much output and was stopped"
            : `command failed: ${failureText({ ...result, stderr: redact.text(result.stderr) })}`;
        return textResult(truncateMiddle(redact.text([header, body].filter(Boolean).join("\n"))));
      },
    }),
  );

  tools.push(
    defineTool({
      name: "list_dir",
      label: "List Directory",
      description:
        `List files and directories in ${rootsText()}. Relative paths are relative to /sandbox. ` +
        "Trailing '/' marks directories.",
      parameters: Type.Object({
        path: Type.Optional(Type.String({ description: "Directory to list (default: /sandbox)." })),
      }),
      execute: async (params, context) => {
        const resolved = resolve(params.path);
        const display = params.path ?? resolved.container;
        const info = await look(container, resolved.container, "list", {
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        });
        if (!info.exists) throw new Error(`no such directory: ${display}`);
        if (!info.isDirectory) throw new Error(`not a directory: ${display}`);
        const { result } = info;
        if (result.exitCode !== 0) throw new Error(`could not list ${display}: ${failureText(result)}`);
        const names = result.stdout
          .toString("utf8")
          .split("\n")
          .filter((line) => line !== "")
          .sort();
        // A file name can hold a Secret's value; the listing is redacted like the rest.
        return textResult(redactor().text(names.join("\n")));
      },
    }),
  );

  tools.push(
    defineTool({
      name: "read_file",
      label: "Read File",
      description:
        `Read a text file from ${rootsText()}, or a range of its lines. Lines are numbered ` +
        `(\`<line>\\t<text>\`). Reads up to ${DEFAULT_READ_LINES} lines from \`offset\` (default: line 1); when ` +
        "the output stops early it ends with a [lines A-B of N; continue with offset=...] note. Use grep " +
        "to find the lines you need, then read just that range.",
      parameters: Type.Object({
        path: Type.String({ description: "Path to read; relative paths are relative to /sandbox." }),
        offset: Type.Optional(Type.Number({ description: "1-based line to start reading from (default 1)." })),
        limit: Type.Optional(
          Type.Number({ description: `Maximum number of lines to read (default ${DEFAULT_READ_LINES}).` }),
        ),
      }),
      execute: async (params, context) => {
        const resolved = resolve(params.path);
        const display = params.path;
        const info = await look(container, resolved.container, "read", {
          maxBytes: MAX_READ_BYTES,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        });
        if (!info.exists) throw new Error(`no such file: ${display}`);
        if (!info.isFile) throw new Error(`not a file: ${display}`);
        if (info.size > MAX_READ_BYTES) {
          return textResult(
            `[file too large to read (${info.size} bytes, max ${MAX_READ_BYTES}); use bash (head/tail/sed -n) to inspect it]`,
          );
        }
        const bytes = contentOf(info);
        if (bytes.length === 0) return textResult("(empty file)");
        if (bytes.subarray(0, 8192).includes(0)) {
          return textResult(`[binary file (${bytes.length} bytes); use bash (file, xxd, strings, ...) to inspect it]`);
        }
        // Redact the raw file text first: `formatLineRange` shortens long lines
        // and stops at a budget, and either cut could split a value.
        const formatted = formatLineRange(redactor().text(display), redactor().text(bytes.toString("utf8")), {
          ...(params.offset === undefined ? {} : { offset: params.offset }),
          ...(params.limit === undefined ? {} : { limit: params.limit }),
          maxChars: MAX_TOOL_OUTPUT,
        });
        return textResult(formatted.text);
      },
    }),
  );

  tools.push(
    defineTool({
      name: "grep",
      label: "Grep",
      description:
        "Search file contents with a regular expression and list matches as `path:line:text`. " +
        "Searches a directory recursively (skipping .gitignored and hidden files) or a single file, " +
        `under ${rootsText()}. Use it to locate code, then read_file with offset/limit around ` +
        "the match.",
      parameters: Type.Object({
        pattern: Type.String({ description: "Regular expression to search for." }),
        path: Type.Optional(
          Type.String({ description: "File or directory to search (default: /sandbox)." }),
        ),
        glob: Type.Optional(
          Type.String({ description: 'Only search files matching this glob, e.g. "*.rs" or "*.{ts,tsx}".' }),
        ),
        ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search." })),
        fixedStrings: Type.Optional(
          Type.Boolean({ description: "Treat the pattern as a literal string, not a regex." }),
        ),
        maxResults: Type.Optional(
          Type.Number({
            description: `Maximum matches to return (default ${DEFAULT_GREP_RESULTS}, max ${MAX_GREP_RESULTS}).`,
          }),
        ),
      }),
      execute: async (params, context) => {
        const resolved = resolve(params.path);
        const display = params.path ?? resolved.container;
        if (params.pattern === "") throw new Error("pattern is required");
        const limit = matchLimit(params.maxResults);
        const request: GrepRequest = {
          pattern: params.pattern,
          ...(params.glob === undefined ? {} : { glob: params.glob }),
          ...(params.ignoreCase === undefined ? {} : { ignoreCase: params.ignoreCase }),
          ...(params.fixedStrings === undefined ? {} : { fixedStrings: params.fixedStrings }),
          maxResults: params.maxResults,
        };
        const info = await look(container, resolved.container, "grep", {
          args: ripgrepArgs(request, resolved.container),
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        });
        if (!info.exists) throw new Error(`no such file or directory: ${display}`);
        if (!ripgrepLogged) {
          ripgrepLogged = true;
          log(
            `grep: ripgrep ${info.noRipgrep ? "cannot run" : "is available"} in ${container.name}; ` +
              `using ${info.noRipgrep ? "the daemon-side walker" : "it"}`,
          );
        }
        let outcome;
        if (!info.noRipgrep) {
          const { result } = info;
          if (result.exitCode === 2 && result.stdout.length === 0) {
            const detail = result.stderr.trim().split("\n")[0] ?? "invalid pattern or path";
            throw new Error(`grep failed: ${detail}`);
          }
          const matches = parseRipgrepJson(result.stdout.toString("utf8"), resolved.container);
          outcome = { matches: matches.slice(0, limit), more: matches.length > limit };
        } else {
          outcome = walkGrep(resolved.host, request, limit);
        }
        // Redact before `formatMatches` clips a match to its line budget: a
        // match that holds a value is replaced whole, never cut in half.
        const redact = redactor();
        const redacted = {
          matches: outcome.matches.map((match) => ({
            file: redact.text(match.file),
            line: match.line,
            text: redact.text(match.text),
          })),
          more: outcome.more,
        };
        return textResult(
          formatMatches(redact.text(display), info.isDirectory, redacted, limit, redact.text(params.pattern)),
        );
      },
    }),
  );

  tools.push(
    defineTool({
      name: "write_file",
      label: "Write File",
      description:
        `Write text content to a file in ${rootsText()}, creating parent directories as needed. ` +
        "Use this for new files; prefer edit_file to change existing files.",
      parameters: Type.Object({
        path: Type.String({ description: "Path to write; relative paths are relative to /sandbox." }),
        content: Type.String({ description: "The full text content to write." }),
      }),
      execute: async (params, context) => {
        const resolved = resolve(params.path);
        refuseSkillsWrite(resolved, params.path);
        try {
          await writeInContainer(container, resolved.container, params.content, context.signal);
        } catch (error) {
          throw new Error(`could not write ${params.path}: ${error instanceof Error ? error.message : String(error)}`);
        }
        return textResult(`wrote ${params.path} (${Buffer.byteLength(params.content, "utf8")} bytes)`);
      },
    }),
  );

  tools.push(
    defineTool({
      name: "edit_file",
      label: "Edit File",
      description:
        `Replace an exact string in a file in ${rootsText()}. Use for surgical edits instead of ` +
        "rewriting the whole file. `oldString` must match the file exactly (including indentation) and " +
        "be unique unless replaceAll is set; copy it from read_file output without the line-number " +
        "prefix. On failure the error says where the closest match is.",
      parameters: Type.Object({
        path: Type.String({ description: "Path to edit; relative paths are relative to /sandbox." }),
        oldString: Type.String({ description: "Exact text to replace." }),
        newString: Type.String({ description: "Replacement text." }),
        replaceAll: Type.Optional(Type.Boolean({ description: "Replace every occurrence (default false)." })),
      }),
      execute: async (params, context) => {
        const resolved = resolve(params.path);
        refuseSkillsWrite(resolved, params.path);
        const display = params.path;
        const info = await look(container, resolved.container, "read", {
          maxBytes: MAX_READ_BYTES,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        });
        if (!info.exists) throw new Error(`no such file: ${display}`);
        if (!info.isFile) throw new Error(`not a file: ${display}`);
        if (params.oldString === "") throw new Error("oldString must not be empty (use write_file to create a file)");
        if (info.size > MAX_READ_BYTES) throw new Error(`not a file: ${display} (too large to edit; use bash)`);
        const bytes = contentOf(info);
        const content = bytes.toString("utf8");
        // Written back as UTF-8, every other byte in the file would be damaged.
        if (!Buffer.from(content, "utf8").equals(bytes)) {
          throw new Error(`${display} is not valid UTF-8, so edit_file cannot change it safely; use bash`);
        }
        const at = occurrenceLines(content, params.oldString);
        if (at.length === 0) {
          // The diagnostic quotes the file: it is redacted before it is quoted.
          const redact = redactor();
          throw new Error(explainNoMatch(redact.text(content), redact.text(params.oldString), redact.text(display)));
        }
        if (at.length > 1 && params.replaceAll !== true) {
          throw new Error(
            `oldString appears ${at.length} times in ${display} (at lines ${lineList(at)}); include more ` +
              "surrounding lines to make it unique, or set replaceAll",
          );
        }
        const updated =
          params.replaceAll === true
            ? content.split(params.oldString).join(params.newString)
            : content.replace(params.oldString, () => params.newString);
        try {
          await writeInContainer(container, resolved.container, updated, context.signal);
        } catch (error) {
          throw new Error(`could not write ${display}: ${error instanceof Error ? error.message : String(error)}`);
        }
        const where = at.length === 1 ? `at line ${at[0]}` : `at lines ${lineList(at)}`;
        return textResult(`edited ${display} (${at.length} replacement${at.length === 1 ? "" : "s"} ${where})`);
      },
    }),
  );

  if (supportsImage) {
    tools.push(
      defineTool({
        name: "read_image",
        label: "Read Image",
        description:
          `Load a PNG/JPEG/GIF/WebP image from ${rootsText()} so you can look at it ` +
          "(diagrams, plots, screenshots). The image is returned as an image block to the model.",
        parameters: Type.Object({
          path: Type.String({ description: "Path of the image; relative paths are relative to /sandbox." }),
        }),
        execute: async (params, context) => {
          const resolved = resolve(params.path);
          const display = params.path;
          const extension = path.posix.extname(resolved.container).toLowerCase();
          const mimeType = IMAGE_MIME[extension];
          const info = await look(container, resolved.container, mimeType === undefined ? "none" : "base64", {
            maxBytes: MAX_IMAGE_BYTES,
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          });
          if (!info.exists) throw new Error(`no such file: ${display}`);
          if (!info.isFile) throw new Error(`not a file: ${display}`);
          if (mimeType === undefined) {
            throw new Error(
              `unsupported image type ${extension === "" ? "(none)" : extension}; use .png, .jpg, .jpeg, .gif, or .webp`,
            );
          }
          if (info.size > MAX_IMAGE_BYTES) {
            throw new Error(`image too large (${info.size} bytes; max ${MAX_IMAGE_BYTES})`);
          }
          const { result } = info;
          if (result.exitCode !== 0) throw new Error(`could not read ${display}: ${failureText(result)}`);
          const data = result.stdout.toString("utf8").replace(/\s+/g, "");
          // The bytes decide, not the name: a Provider refuses an image that is
          // not what it is said to be, and then every later request with it.
          const actualType = imageTypeOf(Buffer.from(data.slice(0, 64), "base64"));
          if (actualType === null) throw new Error(`${display} is not a PNG, JPEG, GIF or WebP image (${info.size} bytes)`);
          return {
            content: [
              { type: "text", text: `Image ${display} (${info.size} bytes, ${actualType})` },
              { type: "image", mimeType: actualType, data },
            ],
            details: {},
          };
        },
      }),
    );
  }

  // Every tool's result and every error it throws passes the redactor once
  // more on the way out: the last thing the tools do before the text reaches
  // the Agent, the model and the transcript.
  return tools.map((tool) => withRedaction(tool, redactor));
}
