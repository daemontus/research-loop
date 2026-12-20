/**
 * The `grep` tool: search file contents and return `path:line:text` matches,
 * so an Agent can find a spot and then read just that range.
 *
 * Ported from v1, with both of its back ends:
 *
 * - ripgrep inside the Container when `rg` is on the Container's `PATH`
 *   (checked once per Container): `rg --json` output is parsed here. The
 *   default Environment has no ripgrep yet; ticket 08 bind-mounts a static
 *   `rg` read-only, and then this path takes over automatically.
 * - otherwise a small built-in walker in the daemon over the mount
 *   directories the Container sees (`/sandbox`, `/scratch`), which needs no
 *   tools in the image at all. It skips symlinks, so it cannot be led out of
 *   the Container view.
 */
import fs from "node:fs";
import path from "node:path";

/** Matches returned when the Agent does not say. */
export const DEFAULT_GREP_RESULTS = 100;
/** Most matches an Agent may ask for. */
export const MAX_GREP_RESULTS = 500;
const MAX_MATCH_CHARS = 300;
// Built-in walker only (ripgrep applies .gitignore and skips hidden files).
const SKIP_DIRS = new Set([".git", "node_modules", "target", "__pycache__", ".venv", "venv", ".cache"]);
const MAX_WALK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WALK_FILES = 20000;

/** One match. `file` is relative to the searched root ("" when searching a single file). */
export interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

/** What a search found. */
export interface GrepOutcome {
  matches: GrepMatch[];
  /** True when there were more matches than the limit. */
  more: boolean;
}

/** The options a search takes, as the tool's parameters. */
export interface GrepRequest {
  pattern: string;
  glob?: string;
  ignoreCase?: boolean;
  fixedStrings?: boolean;
  maxResults?: number;
}

function clip(text: string): string {
  return text.length > MAX_MATCH_CHARS ? `${text.slice(0, MAX_MATCH_CHARS)}…` : text;
}

/** How many matches a request may return. */
export function matchLimit(maxResults: number | undefined): number {
  return Math.min(MAX_GREP_RESULTS, Math.max(1, Math.floor(Number(maxResults) || DEFAULT_GREP_RESULTS)));
}

/** Basename glob (`*.rs`, `test_?.py`, `*.{js,mjs}`) to a RegExp. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const ch = glob[index] ?? "";
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if (ch === "{") out += "(?:";
    else if (ch === "}") out += ")";
    else if (ch === ",") out += "|";
    else out += ch.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/**
 * Walk a host directory and match lines. `root` is the host path of the
 * search root; matches come back relative to it. Symlinks and special files
 * are skipped, so a link cannot lead the walk out of the mount.
 */
export function walkGrep(root: string, request: GrepRequest, limit: number): GrepOutcome {
  const { pattern, glob, ignoreCase, fixedStrings } = request;
  if (!pattern) throw new Error("pattern is required");
  let re: RegExp;
  try {
    re = new RegExp(fixedStrings === true ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern, ignoreCase ? "i" : "");
  } catch (error) {
    throw new Error(`invalid pattern: ${error instanceof Error ? error.message : String(error)}`);
  }
  const globRe = glob === undefined || glob === "" ? null : globToRegExp(glob);
  const matches: GrepMatch[] = [];
  let scanned = 0;

  const visit = (entry: string): void => {
    if (matches.length > limit || scanned >= MAX_WALK_FILES) return;
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(entry);
    } catch {
      return;
    }
    if (stats.isDirectory()) {
      if (entry !== root && SKIP_DIRS.has(path.basename(entry))) return;
      let names: string[];
      try {
        names = fs.readdirSync(entry).sort();
      } catch {
        return;
      }
      for (const name of names) visit(path.join(entry, name));
      return;
    }
    // lstat: a symlink is neither a file nor a directory here, so it is skipped.
    if (!stats.isFile() || stats.size > MAX_WALK_FILE_BYTES) return;
    if (globRe !== null && !globRe.test(path.basename(entry))) return;
    scanned += 1;
    const buffer = fs.readFileSync(entry);
    if (buffer.subarray(0, 8192).includes(0)) return;
    const lines = buffer.toString("utf8").split("\n");
    const relative = entry === root ? "" : path.relative(root, entry).split(path.sep).join("/");
    for (let index = 0; index < lines.length && matches.length <= limit; index += 1) {
      const line = lines[index] ?? "";
      if (re.test(line)) matches.push({ file: relative, line: index + 1, text: line.replace(/\r$/, "") });
    }
  };

  const rootStats = fs.lstatSync(root);
  if (rootStats.isDirectory()) {
    for (const name of fs.readdirSync(root).sort()) visit(path.join(root, name));
  } else if (rootStats.isFile()) {
    visit(root);
  } else {
    throw new Error("the path to search is neither a file nor a directory");
  }
  const more = matches.length > limit;
  return { matches: matches.slice(0, limit), more };
}

/**
 * Parse `rg --json` output into matches. `root` is the path rg searched, so
 * the reported files come back relative to it.
 */
export function parseRipgrepJson(output: string, root: string): GrepMatch[] {
  const matches: GrepMatch[] = [];
  const prefix = root.endsWith("/") ? root : `${root}/`;
  for (const raw of output.split("\n")) {
    if (raw.trim() === "") continue;
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      continue;
    }
    const record = event as { type?: unknown; data?: { path?: { text?: unknown }; line_number?: unknown; lines?: { text?: unknown } } };
    if (record.type !== "match") continue;
    const file = typeof record.data?.path?.text === "string" ? record.data.path.text : "";
    matches.push({
      file: file.startsWith(prefix) ? file.slice(prefix.length) : file === root ? "" : file,
      line: typeof record.data?.line_number === "number" ? record.data.line_number : 0,
      text: String(record.data?.lines?.text ?? "").replace(/\r?\n$/, ""),
    });
  }
  return matches;
}

/** The ripgrep command line for a request, searching `root` inside the Container. */
export function ripgrepArgs(request: GrepRequest, root: string): string[] {
  const args = ["--json", "--no-config"];
  if (request.ignoreCase === true) args.push("--ignore-case");
  if (request.fixedStrings === true) args.push("--fixed-strings");
  if (request.glob !== undefined && request.glob !== "") args.push("--glob", request.glob);
  args.push("--regexp", request.pattern, "--", root);
  return args;
}

/** Format matches the way the Agent reads them. */
export function formatMatches(display: string, isDirectory: boolean, outcome: GrepOutcome, limit: number, pattern: string): string {
  if (outcome.matches.length === 0) return `no matches for ${JSON.stringify(pattern)} in ${display}`;
  const base = display.replace(/\/+$/, "") || ".";
  const lines = outcome.matches.map(({ file, line, text }) => {
    const shown = isDirectory ? (file === "" ? base : `${base}/${file}`) : display;
    return `${shown}:${line}:${clip(text)}`;
  });
  if (outcome.more) {
    lines.push(`[showing the first ${limit} matches; narrow the pattern, path or glob, or raise maxResults]`);
  }
  return lines.join("\n");
}
