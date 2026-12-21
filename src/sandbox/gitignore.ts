/**
 * `.gitignore` matching for Integration (ticket 21).
 *
 * A Sandbox may hold one or more git repositories (a clone source, an imported
 * tree, a repository an Agent started). A file matched by a `.gitignore` inside
 * a repository in the Sandbox is **build output**: the Factory leaves it out of
 * Conflict checks and drops it at Integration, so two Subagents that both build
 * a `target/` directory never collide over it.
 *
 * This module is a **pure matcher**: it reads `.gitignore` files out of the
 * Sandbox's Layer trees on the host (through `readStackPath`), and runs no
 * `git` binary on Sandbox content at all — so the hardening rule of ticket 14
 * (pinned work tree, isolated config, no hooks, no filters, no prompts) has
 * nothing to harden here. `test/gitignore.test.ts` checks the matcher's answers
 * against real `git check-ignore` output on a fixture repository the test makes
 * itself.
 *
 * ## Supported semantics (the same as git's, and pinned by those tests)
 *
 * - blank lines and lines starting with `#` are ignored; `\#` and `\!` start a
 *   literal pattern;
 * - trailing spaces are stripped unless escaped (`\ `);
 * - a leading `!` negates the rule: a later match re-includes the path;
 * - a trailing `/` makes the rule match **directories only** (`target/`);
 * - a `/` at the start or in the middle anchors the pattern to the directory
 *   that holds the `.gitignore` (`/root-only`, `sub/*.tmp`); without one the
 *   pattern matches at any depth below it (`*.log`, `target`);
 * - `*` matches anything but `/`, `?` one character but `/`, `[a-z]` /
 *   `[!a-z]` a character class, `\` escapes the next character;
 * - `**` — a leading `**/` matches in every directory, a trailing `/**`
 *   everything inside, `/**\/` zero or more directories, and any other `**`
 *   behaves like `*`;
 * - nested `.gitignore` files: a deeper file's rules come after a shallower
 *   file's, and the last matching rule wins;
 * - a path inside a repository is matched against every `.gitignore` in the
 *   directory chain from its **outermost enclosing repository** down to the
 *   path's own directory — which is what `git check-ignore` run at that
 *   repository's root answers, nested repositories included (a `.gitignore` at
 *   the Sandbox root, above a repository, does not apply inside it). A path
 *   that is not inside any repository is never ignored;
 * - a file inside an ignored **directory** is ignored whatever any later rule
 *   says: git cannot re-include a file whose parent directory is excluded, and
 *   neither can this matcher.
 *
 * ## Not supported (documented, not silently different)
 *
 * - `.git/info/exclude` and `core.excludesFile` (a global excludes file): only
 *   `.gitignore` files count — the ticket's rule is "files matched by
 *   `.gitignore` inside any repo in the Sandbox";
 * - POSIX character classes (`[[:alpha:]]`) inside a bracket expression;
 * - a pattern continued over several lines with a trailing `\`;
 * - `case` insensitivity (`core.ignoreCase`): matching is case-sensitive, as
 *   git on Linux is by default;
 * - a repository created by a Checkpoint that is being integrated: repositories
 *   are those of the stack the Checkpoint is being applied to. A `.git`
 *   directory is never matched by a rule itself (git does not track `.git`), so
 *   a path inside `.git/` is never ignored.
 */
import fs from "node:fs";
import path from "node:path";

import { isWhiteout, readStackPath, type LowerLayer } from "./format.ts";

/** One line of a `.gitignore`: a pattern bound to the directory that holds it. */
export interface IgnoreRule {
  /** The directory of the `.gitignore` that holds the rule, relative to the Sandbox root (`""` = the root). */
  base: string;
  /** The rule's own text (the line, with the trailing spaces git ignores stripped), for diagnostics and tests. */
  source: string;
  /** True for a `!` rule: a match re-includes the path. */
  negated: boolean;
  /** True for a pattern ending in `/`: it matches directories only. */
  dirOnly: boolean;
  /** The pattern, matched against a path relative to `base`. */
  pattern: RegExp;
}

/**
 * Strip the spaces git ignores at the end of a line: every trailing space or
 * tab that is not escaped by an odd number of backslashes.
 */
function trimTrailingSpace(line: string): string {
  let end = line.length;
  while (end > 0) {
    const last = line[end - 1];
    if (last !== " " && last !== "\t") break;
    let backslashes = 0;
    let index = end - 2;
    while (index >= 0 && line[index] === "\\") {
      backslashes += 1;
      index -= 1;
    }
    if (backslashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

/** A glob pattern (git's flavour) as a regular expression over a path relative to its `.gitignore`. */
function patternToRegExp(body: string, anchored: boolean): RegExp {
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let out = "";
  let index = 0;
  while (index < body.length) {
    const char = body[index] as string;
    if (char === "*") {
      let run = 1;
      while (body[index + run] === "*") run += 1;
      const start = index;
      const end = index + run - 1;
      const atStart = start === 0 || body[start - 1] === "/";
      const atEnd = end === body.length - 1;
      const followedBySlash = body[end + 1] === "/";
      if (run >= 2 && atStart && followedBySlash) {
        // A leading `**/` (or a `/**/` in the middle): zero or more directories.
        out += "(?:.*/)?";
        index = end + 2;
        continue;
      }
      if (run >= 2 && atStart && atEnd) {
        // A trailing `/**`: everything inside.
        out += ".*";
        index = end + 1;
        continue;
      }
      out += "[^/]*";
      index = end + 1;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }
    if (char === "[") {
      // A bracket expression: `[a-z]`, `[!a-z]`, with `\` escapes inside.
      let close = index + 1;
      let body_ = "";
      if (body[close] === "!") {
        body_ += "^";
        close += 1;
      } else if (body[close] === "^") {
        body_ += "\\^";
        close += 1;
      }
      if (body[close] === "]") {
        body_ += "\\]";
        close += 1;
      }
      while (close < body.length && body[close] !== "]") {
        const inner = body[close] as string;
        if (inner === "\\" && close + 1 < body.length) {
          body_ += `\\${body[close + 1] as string}`;
          close += 2;
          continue;
        }
        body_ += inner === "^" ? "\\^" : inner;
        close += 1;
      }
      if (close >= body.length) {
        // An unclosed class: git treats `[` as a literal character.
        out += "\\[";
        index += 1;
        continue;
      }
      out += `[${body_}]`;
      index = close + 1;
      continue;
    }
    if (char === "\\") {
      if (index + 1 < body.length) {
        out += escape(body[index + 1] as string);
        index += 2;
        continue;
      }
      out += "\\\\";
      index += 1;
      continue;
    }
    out += escape(char);
    index += 1;
  }
  return new RegExp(anchored ? `^${out}$` : `^(?:.*/)?${out}$`);
}

/**
 * Parse the text of one `.gitignore` into rules bound to `base` (the directory
 * that holds the file, relative to the Sandbox root).
 */
export function parseGitignore(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.split("\n")) {
    let line = trimTrailingSpace(rawLine.replace(/\r$/, ""));
    if (line === "") continue;
    if (line.startsWith("#")) continue;
    const source = line;
    let literal = false;
    if (line.startsWith("\\#") || line.startsWith("\\!")) {
      // An escaped leading `#` or `!` is an ordinary character of the pattern.
      literal = true;
    }
    let negated = false;
    if (!literal && line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    }
    if (line === "") continue;
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.replace(/\/+$/, "");
    }
    if (line === "") continue;
    let anchored = false;
    let body = line;
    if (body.startsWith("/")) {
      anchored = true;
      body = body.slice(1);
    } else if (body.includes("/")) {
      anchored = true;
    }
    if (body === "") continue;
    rules.push({ base, source, negated, dirOnly, pattern: patternToRegExp(body, anchored) });
  }
  return rules;
}

/** Is a path under (or at) `base`? `base === ""` is the Sandbox root. */
function isUnder(base: string, rel: string): boolean {
  return base === "" || rel === base || rel.startsWith(`${base}/`);
}

/** The part of `rel` below `base`, or null when `rel` is not under `base`. */
function relativeTo(base: string, rel: string): string | null {
  if (base === "") return rel;
  if (rel === base) return "";
  if (rel.startsWith(`${base}/`)) return rel.slice(base.length + 1);
  return null;
}

/** Do the rules that apply to a path at `rel` (relative to the Sandbox root) match it? */
function matches(rules: readonly IgnoreRule[], rel: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    const relative = relativeTo(rule.base, rel);
    if (relative === null || relative === "") continue;
    if (rule.pattern.test(relative)) ignored = !rule.negated;
  }
  return ignored;
}

/**
 * True when `rel` is ignored by `rules`: the rules of every `.gitignore` in the
 * directory chain from the path's outermost enclosing repository down,
 * evaluated over each directory from that repository's root to the path
 * itself. A directory that is ignored makes every path below it ignored (git
 * cannot re-include a file whose parent directory is excluded), and a rule
 * outside the enclosing repositories (a `.gitignore` at the Sandbox root, above
 * a repository) does not apply.
 */
export function isIgnoredByRules(
  rel: string,
  isDir: boolean,
  rules: readonly IgnoreRule[],
  repos: readonly string[],
): boolean {
  if (rel === "") return false;
  // The outermost enclosing repository, if there is one at all.
  let repo: string | null = null;
  for (const candidate of repos) {
    if (!isUnder(candidate, rel)) continue;
    if (repo === null || candidate.length < repo.length) repo = candidate;
  }
  if (repo === null) return false;
  const parts = rel.split("/");
  if (parts.includes(".git")) return false;
  const applicable = rules.filter((rule) => isUnder(repo, rule.base) && relativeTo(rule.base, rel) !== null);
  if (applicable.length === 0) return false;
  // Each ancestor directory, from the repository's root down.
  const repoDepth = repo === "" ? 0 : repo.split("/").length;
  for (let index = repoDepth; index < parts.length - 1; index += 1) {
    const ancestor = parts.slice(0, index + 1).join("/");
    if (matches(applicable, ancestor, true)) return true;
  }
  return matches(applicable, rel, isDir);
}

/** A compiled `.gitignore` matcher for one Sandbox stack. */
export interface IgnoreMatcher {
  /** True when the path (relative to the Sandbox root) is matched by a `.gitignore` of its repository. */
  isIgnored(rel: string, isDir: boolean): boolean;
  /** The repository roots found (relative to the Sandbox root; `""` is the Sandbox root itself). */
  repos: readonly string[];
  /** The rules that were collected, in evaluation order. */
  rules: readonly IgnoreRule[];
}

/** A matcher that ignores nothing (a Sandbox with no repository, or none with a `.gitignore`). */
const NO_IGNORE: IgnoreMatcher = {
  isIgnored: () => false,
  repos: [],
  rules: [],
};

/** A candidate `.git` or `.gitignore` entry found in one Layer tree. */
interface Candidate {
  rel: string;
  name: ".git" | ".gitignore";
}

/**
 * Every `.git` and `.gitignore` entry in a Layer's delta tree: the only files
 * the matcher needs to locate repositories and their rules. Never descends into
 * a `.git` directory (a `.gitignore` inside one is not a repository rule).
 */
function scanLayerTree(tree: string): Candidate[] {
  const found: Candidate[] = [];
  const walk = (dir: string, prefix: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (isWhiteout(st)) {
        if (name === ".git" || name === ".gitignore") found.push({ rel, name });
        continue;
      }
      if (name === ".git" || name === ".gitignore") {
        found.push({ rel, name });
        if (name === ".git") continue;
      }
      if (st.isDirectory()) walk(abs, rel);
    }
  };
  walk(tree, "");
  return found;
}

/**
 * Collect the `.gitignore` rules of a Sandbox stack.
 *
 * `lowers` is the stack **top first** (the same shape `readStackPath` takes):
 * the Sandbox's Layers with the Checkpoint being integrated on top, so a
 * `.gitignore` the Checkpoint adds, changes or deletes is part of the tree the
 * rules describe — the Ignore rules are evaluated against the state the
 * Checkpoint would leave behind.
 *
 * Repositories are the directories holding a `.git` entry in that merged
 * state; a `.git` entry hidden by a whiteout or an opaque directory of an upper
 * Layer is not one. Rules from nested `.gitignore` files come after those of the
 * directory above, so a deeper file overrides a shallower one.
 */
export function ignoreRulesOfLayers(lowers: readonly LowerLayer[]): IgnoreMatcher {
  const candidates = new Map<string, Candidate>();
  for (const layer of lowers) {
    for (const candidate of scanLayerTree(layer.tree)) {
      if (!candidates.has(candidate.rel)) candidates.set(candidate.rel, candidate);
    }
  }
  if (candidates.size === 0) return NO_IGNORE;
  const repos: string[] = [];
  const ruleEntries: Array<{ rel: string; rules: IgnoreRule[] }> = [];
  for (const candidate of [...candidates.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    const version = readStackPath(lowers, candidate.rel);
    if (candidate.name === ".git") {
      if (version.kind === "dir" || version.kind === "file") {
        const slash = candidate.rel.lastIndexOf("/");
        repos.push(slash === -1 ? "" : candidate.rel.slice(0, slash));
      }
      continue;
    }
    if (version.kind !== "file" || version.bytes === undefined) continue;
    const slash = candidate.rel.lastIndexOf("/");
    const base = slash === -1 ? "" : candidate.rel.slice(0, slash);
    const rules = parseGitignore(version.bytes.toString("utf8"), base);
    if (rules.length > 0) ruleEntries.push({ rel: candidate.rel, rules });
  }
  if (repos.length === 0) return NO_IGNORE;
  // Shallower `.gitignore` files first: their rules come before a deeper
  // file's, so the deeper file's last match wins.
  ruleEntries.sort((a, b) => {
    const depthA = a.rel.split("/").length;
    const depthB = b.rel.split("/").length;
    if (depthA !== depthB) return depthA - depthB;
    return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  });
  const rules = ruleEntries.flatMap((entry) => entry.rules);
  if (rules.length === 0) return { isIgnored: () => false, repos, rules };
  return {
    isIgnored: (rel: string, isDir: boolean): boolean => isIgnoredByRules(rel, isDir, rules, repos),
    repos,
    rules,
  };
}

/**
 * Compile a matcher from a plain directory on the host (a test fixture, or a
 * merged view): one Layer whose tree is `root`.
 */
export function ignoreRulesOfDirectory(root: string): IgnoreMatcher {
  return ignoreRulesOfLayers([{ id: "L0000", tree: root, opaqueDirs: new Set<string>() }]);
}
