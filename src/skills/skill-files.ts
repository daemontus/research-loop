/**
 * Skill files: what a skill folder is, how it is validated, copied and hashed.
 *
 * A **skill** is an Agent Skill directory: a `SKILL.md` at its root whose YAML
 * frontmatter holds a `name` and a `description` (the two fields the Factory
 * requires), plus whatever regular files support it. Skill content is
 * untrusted input — it comes from skills.sh or from a folder on the Operator's
 * machine — so nothing is trusted about it:
 *
 * - the name must be one safe path segment (`[a-z0-9][a-z0-9._-]{0,63}`, with
 *   no `..`), because it becomes `/skills/<name>` in a Container and
 *   `<data dir>/skills/<name>` in the library;
 * - a skill folder may hold only regular files and directories: a symbolic
 *   link (whether it escapes the folder or not), a fifo, a socket or a device
 *   is refused, as is any entry path that would leave the folder;
 * - the folder is capped (`SKILL_LIMITS`): 500 files, 200 directories, 16 MiB
 *   of content, 8 MiB in one file, 16 levels deep, a `SKILL.md` of at most
 *   256 KiB;
 * - files are copied with their permission bits (plus owner-read), never
 *   followed.
 *
 * The content hash is a SHA-256 over the folder's sorted relative entries and
 * their bytes, so the same files always give the same hash.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The file every skill folder must hold at its root. */
export const SKILL_FILE = "SKILL.md";

/**
 * The name of a skill: one safe path segment. It is used both as the library
 * directory name (`<data dir>/skills/<name>`) and as the path inside a
 * Container's `/skills` view (`/skills/<name>/SKILL.md`), so it must never be
 * empty, hold a separator or be `.` or `..`.
 */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Longest skill name. */
export const MAX_SKILL_NAME_LENGTH = 64;
/** Longest description a skill's frontmatter may hold (the Agent Skills spec's cap). */
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024;

/** The documented caps on one skill folder. */
export const SKILL_LIMITS = {
  maxFiles: 500,
  maxDirectories: 200,
  /** Largest single file. */
  maxFileBytes: 8 * 1024 * 1024,
  /** Largest total content of a skill folder. */
  maxTotalBytes: 16 * 1024 * 1024,
  maxDepth: 16,
  /** Largest `SKILL.md`. */
  maxSkillMarkdownBytes: 256 * 1024,
} as const;

/** One skill as an Agent's system prompt lists it: its name and one-line description. */
export interface SkillListing {
  name: string;
  description: string;
}

/** A skill folder that cannot be used as a skill, with why. */
export class SkillValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillValidationError";
  }
}

/** True when `name` is a usable skill name: one safe path segment, no `..`. */
export function isValidSkillName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length <= MAX_SKILL_NAME_LENGTH &&
    !name.includes("..") &&
    SKILL_NAME_PATTERN.test(name)
  );
}

/** What `SKILL.md` frontmatter says about a skill. */
export interface SkillFrontmatter {
  name: string;
  description: string;
  /** Every simple top-level frontmatter field, by key. */
  fields: Record<string, string>;
}

function isScalarBlockMarker(value: string): boolean {
  return /^[|>][+-]?$/.test(value);
}

/**
 * Parse a `SKILL.md`'s YAML frontmatter. Only the two fields the Factory needs
 * are required (`name` and `description`); every other simple `key: value`
 * field is kept as it is, nested blocks are ignored, and a `|` or `>` block
 * scalar for a field is folded the way YAML would fold it.
 */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if ((lines[0] ?? "").trim() !== "---") {
    throw new SkillValidationError(`the skill's ${SKILL_FILE} must start with YAML frontmatter (a --- line)`);
  }
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (trimmed === "---" || trimmed === "...") {
      end = index;
      break;
    }
  }
  if (end < 0) {
    throw new SkillValidationError(`the skill's ${SKILL_FILE} has an unterminated frontmatter block (no closing --- line)`);
  }
  const fields: Record<string, string> = {};
  let index = 1;
  while (index < end) {
    const raw = lines[index] ?? "";
    index += 1;
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) continue;
    // An indented line belongs to a nested structure this parser does not need.
    if (/^\s/.test(raw)) continue;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(raw);
    if (match === null) continue;
    const key = match[1] as string;
    let value = (match[2] ?? "").trim();
    if (isScalarBlockMarker(value)) {
      const folded = value.startsWith(">");
      const block: string[] = [];
      while (index < end && /^\s/.test(lines[index] ?? "") && (lines[index] ?? "").trim() !== "") {
        block.push((lines[index] ?? "").trim());
        index += 1;
      }
      value = folded ? block.join(" ") : block.join("\n");
    } else if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key === "name" || key === "description" || fields[key] === undefined) fields[key] = value;
  }
  const name = (fields.name ?? "").trim();
  const description = (fields.description ?? "").replace(/\s+/g, " ").trim();
  if (name === "") throw new SkillValidationError(`the skill's ${SKILL_FILE} frontmatter has no name`);
  if (!isValidSkillName(name)) {
    throw new SkillValidationError(
      `the skill's ${SKILL_FILE} names it ${JSON.stringify(name)}; a skill name must be one safe path segment ` +
        `(lower-case letters, digits, dot, underscore or dash, starting with a letter or digit, at most ` +
        `${MAX_SKILL_NAME_LENGTH} characters, and no "..")`,
    );
  }
  if (description === "") throw new SkillValidationError(`the skill's ${SKILL_FILE} frontmatter has no description`);
  if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    throw new SkillValidationError(
      `the skill's description is ${description.length} characters; the cap is ${MAX_SKILL_DESCRIPTION_LENGTH}`,
    );
  }
  return { name, description, fields };
}

/** What copying or validating one skill folder saw. */
export interface SkillTreeStats {
  files: number;
  directories: number;
  bytes: number;
}

function entryProblem(relative: string, name: string): string | null {
  if (name === "" || name === "." || name === "..") return `invalid entry name ${JSON.stringify(name)} in ${relative || "."}`;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
    return `invalid entry name ${JSON.stringify(name)} in ${relative || "."}`;
  }
  return null;
}

function inside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

/**
 * Check one directory's entries without following anything: only regular files
 * and real directories, each with a plain name that stays inside the folder.
 */
function listSkillDir(
  dir: string,
  root: string,
  relative: string,
  depth: number,
): Array<{ name: string; relative: string; from: string; stats: fs.Stats }> {
  if (depth > SKILL_LIMITS.maxDepth) {
    throw new SkillValidationError(
      `the skill folder is nested deeper than ${SKILL_LIMITS.maxDepth} levels at ${relative === "" ? "." : relative}`,
    );
  }
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch (error) {
    throw new SkillValidationError(`could not read ${relative === "" ? "." : relative}: ${String(error)}`);
  }
  const entries: Array<{ name: string; relative: string; from: string; stats: fs.Stats }> = [];
  for (const name of names) {
    const problem = entryProblem(relative, name);
    if (problem !== null) throw new SkillValidationError(problem);
    const childRelative = relative === "" ? name : `${relative}/${name}`;
    const from = path.resolve(dir, name);
    if (!inside(root, from) || from === root) {
      throw new SkillValidationError(`the skill folder entry ${childRelative} leaves the skill folder`);
    }
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(from);
    } catch (error) {
      throw new SkillValidationError(`could not inspect ${childRelative}: ${String(error)}`);
    }
    if (stats.isSymbolicLink()) {
      throw new SkillValidationError(
        `the skill folder holds a symbolic link (${childRelative}): a skill may hold only regular files and directories`,
      );
    }
    if (!stats.isFile() && !stats.isDirectory()) {
      throw new SkillValidationError(
        `the skill folder holds a special file (${childRelative}): a skill may hold only regular files and directories`,
      );
    }
    entries.push({ name, relative: childRelative, from, stats });
  }
  return entries;
}

/**
 * Copy one skill folder into `dest` (created fresh; it must not exist yet),
 * enforcing `SKILL_LIMITS`: regular files and directories only, no symbolic
 * links, no special files, no entry outside the folder, and the documented
 * size and entry caps. Returns what was copied.
 */
export function copySkillFolder(source: string, dest: string): SkillTreeStats {
  const root = path.resolve(source);
  const target = path.resolve(dest);
  let rootStats: fs.Stats;
  try {
    rootStats = fs.statSync(root);
  } catch {
    throw new SkillValidationError(`there is no folder at ${source}`);
  }
  if (!rootStats.isDirectory()) throw new SkillValidationError(`${source} is not a directory`);
  const stats: SkillTreeStats = { files: 0, directories: 0, bytes: 0 };
  fs.mkdirSync(target, { recursive: false, mode: 0o700 });
  const walk = (fromDir: string, toDir: string, relative: string, depth: number): void => {
    for (const entry of listSkillDir(fromDir, root, relative, depth)) {
      const to = path.resolve(toDir, entry.name);
      if (!inside(target, to)) throw new SkillValidationError(`the skill folder entry ${entry.relative} leaves the skill folder`);
      if (entry.stats.isDirectory()) {
        stats.directories += 1;
        if (stats.directories > SKILL_LIMITS.maxDirectories) {
          throw new SkillValidationError(`the skill folder holds more than ${SKILL_LIMITS.maxDirectories} directories`);
        }
        fs.mkdirSync(to, { mode: 0o700 });
        walk(entry.from, to, entry.relative, depth + 1);
        continue;
      }
      stats.files += 1;
      if (stats.files > SKILL_LIMITS.maxFiles) {
        throw new SkillValidationError(`the skill folder holds more than ${SKILL_LIMITS.maxFiles} files`);
      }
      if (entry.stats.size > SKILL_LIMITS.maxFileBytes) {
        throw new SkillValidationError(
          `${entry.relative} is ${entry.stats.size} bytes; a skill file may be at most ${SKILL_LIMITS.maxFileBytes} bytes`,
        );
      }
      stats.bytes += entry.stats.size;
      if (stats.bytes > SKILL_LIMITS.maxTotalBytes) {
        throw new SkillValidationError(`the skill folder holds more than ${SKILL_LIMITS.maxTotalBytes} bytes of files`);
      }
      fs.copyFileSync(entry.from, to);
      // Keep the file's own bits but make sure its owner can read it.
      fs.chmodSync(to, (entry.stats.mode & 0o777) | 0o400);
    }
  };
  walk(root, target, "", 0);
  return stats;
}

/**
 * Check a skill folder in place: it must hold a regular `SKILL.md` at its root
 * whose frontmatter carries a valid name and a description, and nothing in it
 * may be a symbolic link, a special file, or violate `SKILL_LIMITS`.
 */
export function readSkillFolder(dir: string): SkillFrontmatter {
  const root = path.resolve(dir);
  const skillFile = path.join(root, SKILL_FILE);
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(skillFile);
  } catch {
    throw new SkillValidationError(`the folder holds no ${SKILL_FILE} at its root`);
  }
  if (stats.isSymbolicLink()) throw new SkillValidationError(`${SKILL_FILE} is a symbolic link`);
  if (!stats.isFile()) throw new SkillValidationError(`${SKILL_FILE} is not a regular file`);
  if (stats.size > SKILL_LIMITS.maxSkillMarkdownBytes) {
    throw new SkillValidationError(
      `${SKILL_FILE} is ${stats.size} bytes; the cap is ${SKILL_LIMITS.maxSkillMarkdownBytes} bytes`,
    );
  }
  const frontmatter = parseSkillFrontmatter(fs.readFileSync(skillFile, "utf8"));
  const check = (fromDir: string, relative: string, depth: number): void => {
    for (const entry of listSkillDir(fromDir, root, relative, depth)) {
      if (entry.stats.isDirectory()) {
        check(entry.from, entry.relative, depth + 1);
        continue;
      }
      if (entry.stats.size > SKILL_LIMITS.maxFileBytes) {
        throw new SkillValidationError(
          `${entry.relative} is ${entry.stats.size} bytes; a skill file may be at most ${SKILL_LIMITS.maxFileBytes} bytes`,
        );
      }
    }
  };
  check(root, "", 0);
  return frontmatter;
}

/**
 * The content hash of a skill folder: SHA-256 over its sorted entries — each
 * directory's relative path, and each regular file's relative path and bytes.
 * The same files always give the same hash, whatever their timestamps.
 */
export function hashSkillFolder(dir: string): string {
  const root = path.resolve(dir);
  const hash = crypto.createHash("sha256");
  const visited: { relative: string; kind: "d" | "f"; from: string; size: number }[] = [];
  const walk = (current: string, relative: string, depth: number): void => {
    for (const entry of listSkillDir(current, root, relative, depth)) {
      if (entry.stats.isDirectory()) {
        visited.push({ relative: entry.relative, kind: "d", from: entry.from, size: 0 });
        walk(entry.from, entry.relative, depth + 1);
        continue;
      }
      visited.push({ relative: entry.relative, kind: "f", from: entry.from, size: entry.stats.size });
    }
  };
  walk(root, "", 0);
  visited.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  for (const entry of visited) {
    hash.update(entry.kind);
    hash.update("\0");
    hash.update(entry.relative);
    hash.update("\0");
    if (entry.kind === "f") {
      hash.update(String(entry.size));
      hash.update("\0");
      hash.update(fs.readFileSync(entry.from));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}
