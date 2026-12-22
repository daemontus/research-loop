/**
 * The Skill library (ticket 10): install skills from skills.sh or a local
 * folder, pin, list and remove them — and give each Session its own read-only
 * `/skills` view of the skills it was given.
 *
 * **Layout.** `<data dir>/skills/<name>/` is the library's pinned copy of one
 * skill's files; SQLite holds its metadata (description, source, version,
 * content hash, pin, timestamps). `<data dir>/sessions/<sessionId>/skills/` is
 * a **per-Session copy** of the skills that Session was launched with (plus any
 * the reviewer approved installing at runtime): it is bind-mounted read-only at
 * `/skills` in every Agent's Container, so adding a skill's directory to it
 * later makes its files visible inside the running Containers at once — which
 * is how a runtime-approved skill becomes available without a restart. The
 * per-Session copy goes when the Session ends (or in the startup sweep after a
 * crash); the library copy is unaffected.
 *
 * **Pins.** A pinned skill keeps its copy: installing the same name again is
 * `409 skill_pinned` unless the request says `repin: true`. `version` records
 * the resolved version — for skills.sh the CLI's recorded commit (or its
 * reported hash), for a local folder the folder's content hash — and
 * `contentHash` is always the SHA-256 of the library copy's files.
 *
 * **skills.sh.** The install runs the `skills` CLI on the host in a throw-away
 * working directory (`src/skills/cli.ts`), validates and copies what it
 * installed into the library, and deletes the working directory. No test needs
 * the network: the CLI runner is a seam and the tests use a fake `skills`
 * binary on a temporary PATH.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { FactoryStore, SessionSkillRow, SkillRow } from "../daemon/store.ts";
import { FactoryError, notFound } from "../errors.ts";
import { removeTree } from "../sandbox/fuse.ts";
import type { Skill, SkillSourceKind } from "../schema.ts";
import {
  createSkillsCli,
  installedFromCliOutput,
  readSkillsLock,
  SkillsCliUnavailableError,
  type SkillsCli,
  type SkillsCliRun,
} from "./cli.ts";
import {
  SKILL_FILE,
  SkillValidationError,
  copySkillFolder,
  hashSkillFolder,
  isValidSkillName,
  readSkillFolder,
  type SkillFrontmatter,
  type SkillListing,
} from "./skill-files.ts";

/** The library directory under the data directory. */
export const SKILL_LIBRARY_DIR = "skills";
/** The per-Session view's directory under `<data dir>/sessions/<sessionId>`. */
export const SESSION_SKILLS_DIR = "skills";
/** Longest accepted source ref or selector, matching the API schema. */
export const MAX_SKILL_REF_LENGTH = 500;
export const MAX_SKILL_SELECTOR_LENGTH = 100;

/**
 * The **bundled skills** this build ships (ticket 30): skill folders inside
 * the bundle (`src/skills/bundled/<name>/`), seeded into the Skill library
 * with the source kind `bundled` on every start. They are the Factory's own
 * skills — the `github` one is attached to every Session with a Git identity.
 *
 * A bundled skill is refreshed when its files in the bundle change, unless
 * the Operator pinned it; a skill of the same name installed from elsewhere
 * (skills.sh or a local folder) is left alone — that install is the Operator's
 * choice, and the bundle does not overwrite it.
 */
export const BUNDLED_SKILLS: readonly string[] = ["github"];

/** The name of the bundled skill a Session with a Git identity always gets (ticket 30). */
export const GITHUB_SKILL_NAME = "github";

/** The folder a bundled skill's files ship in, beside this module. */
export function bundledSkillSourceDir(name: string): string {
  return path.dirname(fileURLToPath(new URL(`./bundled/${name}/${SKILL_FILE}`, import.meta.url)));
}

/** Where one Session's `/skills` view lives on the host. */
export function sessionSkillsDir(home: string, sessionId: string): string {
  return path.join(path.resolve(home), "sessions", sessionId, SESSION_SKILLS_DIR);
}

/** Where the Skill library lives on the host. */
export function skillLibraryRoot(home: string): string {
  return path.join(path.resolve(home), SKILL_LIBRARY_DIR);
}

/** Where one library skill's files live. `name` must be a valid skill name. */
export function skillLibraryDir(home: string, name: string): string {
  return path.join(skillLibraryRoot(home), name);
}

export type { SkillListing };

/** Options for `SkillsService`. */
export interface SkillsServiceOptions {
  home: string;
  store: FactoryStore;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** The `skills` CLI runner; defaults to the real one (`src/skills/cli.ts`). */
  cli?: SkillsCli;
}

function invalidSkill(message: string): FactoryError {
  return new FactoryError(400, "invalid_skill", message);
}

function invalid(message: string): FactoryError {
  return new FactoryError(400, "invalid_request", message);
}

/** Check a skills.sh ref or selector before it reaches an argv array. */
function checkCliValue(label: string, raw: unknown, max: number): string {
  if (typeof raw !== "string") throw invalid(`${label} must be a string`);
  const value = raw.trim();
  if (value === "") throw invalid(`${label} must not be empty`);
  if (value.length > max) throw invalid(`${label} must be at most ${max} characters`);
  if (value.startsWith("-")) throw invalid(`${label} must not start with "-" (it would be read as an option)`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw invalid(`${label} must not hold control characters`);
  return value;
}

/** A short, safe excerpt of the CLI's output for an error message. */
function excerpt(run: { stdout: string; stderr: string }): string {
  const text = [run.stdout, run.stderr]
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join("\n---\n");
  const clipped = text.length <= 1200 ? text : `${text.slice(0, 600)}\n…\n${text.slice(text.length - 600)}`;
  return clipped === "" ? "(no output)" : clipped;
}

/** True when `child` is `parent` or inside it. */
function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function toSkill(row: SkillRow): Skill {
  return {
    name: row.name,
    description: row.description,
    source: {
      kind: row.sourceKind as SkillSourceKind,
      ref: row.sourceRef,
      ...(row.sourceSkill === null ? {} : { skill: row.sourceSkill }),
    },
    version: row.version,
    contentHash: row.contentHash,
    pinned: row.pinned,
    installedAt: row.installedAt,
    updatedAt: row.updatedAt,
  };
}

export class SkillsService {
  #home: string;
  #store: FactoryStore;
  #log: (line: string) => void;
  #cli: SkillsCli;

  constructor(options: SkillsServiceOptions) {
    this.#home = path.resolve(options.home);
    this.#store = options.store;
    this.#log = options.log ?? (() => {});
    const env = options.env ?? process.env;
    this.#cli = options.cli ?? createSkillsCli({ env });
  }

  /** Every skill in the library, by name. */
  list(): Skill[] {
    return this.#store.listSkills().map(toSkill);
  }

  /** One skill in the library; `404 not_found` when there is none with that name. */
  get(name: string): Skill {
    const row = this.#store.getSkill(name);
    if (row === null) throw notFound(`there is no skill named ${JSON.stringify(name)} in the Skill library`);
    return toSkill(row);
  }

  /** One skill in the library, or null. */
  find(name: string): Skill | null {
    const row = this.#store.getSkill(name);
    return row === null ? null : toSkill(row);
  }

  /** The skills a launch asked for, checked: a name that is not in the library is `400 unknown_skill`. */
  requireForLaunch(names: readonly string[]): Skill[] {
    const unique: string[] = [];
    for (const raw of names) {
      if (!isValidSkillName(raw)) {
        throw new FactoryError(400, "invalid_request", `invalid skill name ${JSON.stringify(raw)}`);
      }
      if (!unique.includes(raw)) unique.push(raw);
    }
    const skills: Skill[] = [];
    for (const name of unique) {
      const row = this.#store.getSkill(name);
      if (row === null) {
        throw new FactoryError(
          400,
          "unknown_skill",
          `there is no skill named ${JSON.stringify(name)} in the Skill library; install it first`,
        );
      }
      skills.push(toSkill(row));
    }
    return skills;
  }

  /**
   * Install a skill from a host folder. The folder is copied to a staging
   * directory, validated (a `SKILL.md` with a valid name and description, only
   * regular files and directories, the limits) and only then moved into the
   * library under the name its frontmatter gives it.
   */
  installLocal(input: { path: string; pin?: boolean; repin?: boolean }): Skill {
    const raw = typeof input.path === "string" ? input.path.trim() : "";
    if (raw === "") throw invalid("a local skill needs the path of its folder");
    if (raw.length > 4096) throw invalid("the skill folder path is too long");
    const source = path.resolve(raw);
    let stats: fs.Stats;
    try {
      stats = fs.statSync(source);
    } catch {
      throw invalidSkill(`there is no folder at ${raw}`);
    }
    if (!stats.isDirectory()) throw invalidSkill(`${raw} is not a directory`);
    const root = skillLibraryRoot(this.#home);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const staging = fs.mkdtempSync(path.join(root, ".tmp-"));
    try {
      const copied = path.join(staging, "skill");
      try {
        copySkillFolder(source, copied);
      } catch (error) {
        throw this.#skillError(error);
      }
      let frontmatter: SkillFrontmatter;
      let contentHash: string;
      try {
        frontmatter = readSkillFolder(copied);
        contentHash = hashSkillFolder(copied);
      } catch (error) {
        throw this.#skillError(error);
      }
      return this.#commit({
        name: frontmatter.name,
        description: frontmatter.description,
        sourceKind: "local",
        sourceRef: source,
        sourceSkill: null,
        version: contentHash,
        contentHash,
        copiedDir: copied,
        pin: input.pin,
        repin: input.repin,
      });
    } finally {
      removeTree(staging);
    }
  }

  /**
   * Install a skill from skills.sh through the `skills` CLI on the host.
   *
   * The CLI runs in a throw-away working directory under `<data dir>/tmp`; it
   * must report exactly one installed skill, whose folder (confined to that
   * working directory) is copied, validated and moved into the library. The
   * recorded version is the commit from the CLI's `skills-lock.json`, else its
   * reported hash, else the content hash.
   */
  async installRegistry(input: { ref: string; skill?: string; pin?: boolean; repin?: boolean }): Promise<Skill> {
    const ref = checkCliValue("the skills.sh source", input.ref, MAX_SKILL_REF_LENGTH);
    const selector =
      input.skill === undefined || input.skill === ""
        ? undefined
        : checkCliValue("the skill selector", input.skill, MAX_SKILL_SELECTOR_LENGTH);
    if (this.#cli.command() === null) {
      throw new FactoryError(
        503,
        "skills_cli_unavailable",
        "the `skills` CLI is not available: install it with `npm install -g skills` (or set " +
          "PAT_A_MAT_SKILLS_CLI to its path), or make sure npx is on the PATH",
      );
    }
    const tmpRoot = path.join(this.#home, "tmp");
    fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    const workdir = fs.mkdtempSync(path.join(tmpRoot, "skill-install-"));
    try {
      let run: SkillsCliRun;
      try {
        run = await this.#cli.add({ ref, ...(selector === undefined ? {} : { skill: selector }) }, { cwd: workdir });
      } catch (error) {
        if (error instanceof SkillsCliUnavailableError) {
          throw new FactoryError(503, "skills_cli_unavailable", error.message);
        }
        throw error;
      }
      return await this.#finishRegistryInstall({
        ref,
        selector,
        workdir,
        run,
        pin: input.pin,
        repin: input.repin,
      });
    } finally {
      removeTree(workdir);
    }
  }

  async #finishRegistryInstall(input: {
    ref: string;
    selector: string | undefined;
    workdir: string;
    run: SkillsCliRun;
    pin?: boolean;
    repin?: boolean;
  }): Promise<Skill> {
    const { ref, selector, workdir, run } = input;
    if (run.timedOut) {
      throw new FactoryError(502, "skill_install_failed", `the skills CLI timed out for ${ref}`);
    }
    if (run.spawnError !== null) {
      throw new FactoryError(502, "skill_install_failed", `the skills CLI could not start: ${run.spawnError}`);
    }
    if (run.exitCode !== 0) {
      throw new FactoryError(
        502,
        "skill_install_failed",
        `the skills CLI failed for ${ref} (exit code ${String(run.exitCode)}):\n${excerpt(run)}`,
      );
    }
    const installed = installedFromCliOutput(run.stdout).filter(
      (entry) => entry.status === "installed" || entry.status === "updated" || entry.status === "copied",
    );
    if (installed.length === 0) {
      throw new FactoryError(
        502,
        "skill_install_failed",
        `the skills CLI reported no installed skill for ${ref}:\n${excerpt(run)}`,
      );
    }
    if (installed.length > 1) {
      const names = installed.map((entry) => entry.name).join(", ");
      throw new FactoryError(
        502,
        "skill_install_failed",
        `the skills CLI installed ${installed.length} skills (${names}); name one skill with the request's \`skill\``,
      );
    }
    const entry = installed[0] as (typeof installed)[number];
    if (entry.path === null || entry.path.trim() === "") {
      throw new FactoryError(
        502,
        "skill_install_failed",
        `the skills CLI did not report where it installed ${entry.name}:\n${excerpt(run)}`,
      );
    }
    const installedPath = path.resolve(workdir, entry.path);
    if (!inside(workdir, installedPath) || installedPath === path.resolve(workdir)) {
      throw new FactoryError(
        502,
        "skill_install_failed",
        `the skills CLI reported ${entry.name} outside its working directory (${entry.path}); refusing it`,
      );
    }
    let stats: fs.Stats;
    try {
      stats = fs.statSync(installedPath);
    } catch {
      throw new FactoryError(
        502,
        "skill_install_failed",
        `the skills CLI reported ${entry.name} at ${entry.path}, but there is nothing there`,
      );
    }
    if (!stats.isDirectory()) {
      throw new FactoryError(502, "skill_install_failed", `the skills CLI installed ${entry.name} as a file, not a folder`);
    }
    const root = skillLibraryRoot(this.#home);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const staging = fs.mkdtempSync(path.join(root, ".tmp-"));
    try {
      const copied = path.join(staging, "skill");
      let frontmatter: SkillFrontmatter;
      let contentHash: string;
      try {
        copySkillFolder(installedPath, copied);
        frontmatter = readSkillFolder(copied);
        contentHash = hashSkillFolder(copied);
      } catch (error) {
        throw this.#skillError(error);
      }
      const lock = readSkillsLock(workdir);
      const locked = lock.find((item) => item.name === frontmatter.name) ?? (lock.length === 1 ? lock[0] : undefined);
      const version = locked?.commit ?? (entry.hash !== null && entry.hash !== "" ? entry.hash : contentHash);
      return this.#commit({
        name: frontmatter.name,
        description: frontmatter.description,
        sourceKind: "skills.sh",
        sourceRef: ref,
        sourceSkill: selector ?? null,
        version,
        contentHash,
        copiedDir: copied,
        pin: input.pin,
        repin: input.repin,
      });
    } finally {
      removeTree(staging);
    }
  }

  /** Move a validated staging copy into the library, honouring pins. */
  #commit(input: {
    name: string;
    description: string;
    sourceKind: string;
    sourceRef: string;
    sourceSkill: string | null;
    version: string;
    contentHash: string;
    copiedDir: string;
    pin?: boolean;
    repin?: boolean;
  }): Skill {
    const existing = this.#store.getSkill(input.name);
    if (existing !== null && existing.pinned && input.repin !== true) {
      throw new FactoryError(
        409,
        "skill_pinned",
        `the skill ${input.name} is pinned; pass repin: true to replace it`,
      );
    }
    const dest = skillLibraryDir(this.#home, input.name);
    if (fs.existsSync(dest)) removeTree(dest);
    fs.renameSync(input.copiedDir, dest);
    const pinned = input.pin ?? existing?.pinned ?? false;
    const row = this.#store.putSkill({
      name: input.name,
      description: input.description,
      sourceKind: input.sourceKind,
      sourceRef: input.sourceRef,
      sourceSkill: input.sourceSkill,
      version: input.version,
      contentHash: input.contentHash,
      pinned,
      ...(existing === null ? {} : { installedAt: existing.installedAt }),
      updatedAt: new Date().toISOString(),
    });
    this.#log(
      `skill library: ${existing === null ? "installed" : "replaced"} ${input.name} from ${
        input.sourceKind
      } (${input.sourceRef}${input.sourceSkill === null ? "" : ` skill ${input.sourceSkill}`}), version ${row.version}, ` +
        `sha256 ${row.contentHash.slice(0, 12)}${pinned ? ", pinned" : ""}`,
    );
    return toSkill(row);
  }

  /**
   * Seed the bundled skills into the library (ticket 30), idempotently: a
   * missing one is installed with source kind `bundled`, one whose files in the
   * bundle changed is replaced (unless the Operator pinned it), and a skill of
   * the same name that came from somewhere else is left alone. Returns every
   * bundled skill as the library holds it.
   */
  ensureBundledSkills(): Skill[] {
    const out: Skill[] = [];
    for (const name of BUNDLED_SKILLS) {
      const source = bundledSkillSourceDir(name);
      if (!fs.existsSync(path.join(source, SKILL_FILE))) continue;
      let frontmatter: SkillFrontmatter;
      let contentHash: string;
      try {
        frontmatter = readSkillFolder(source);
        contentHash = hashSkillFolder(source);
      } catch (error) {
        this.#log(`skill library: the bundled skill ${name} cannot be read: ${String(error)}`);
        continue;
      }
      const existing = this.#store.getSkill(name);
      if (existing !== null) {
        const ours = existing.sourceKind === "bundled";
        if (!ours || existing.contentHash === contentHash || existing.pinned) {
          out.push(toSkill(existing));
          continue;
        }
      }
      const root = skillLibraryRoot(this.#home);
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      const staging = fs.mkdtempSync(path.join(root, ".tmp-"));
      try {
        const copied = path.join(staging, "skill");
        copySkillFolder(source, copied);
        out.push(
          this.#commit({
            name: frontmatter.name,
            description: frontmatter.description,
            sourceKind: "bundled",
            sourceRef: `pat-a-mat:${name}`,
            sourceSkill: null,
            version: contentHash,
            contentHash,
            copiedDir: copied,
            ...(existing === null || existing.sourceKind !== "bundled" ? {} : { repin: false }),
          }),
        );
      } catch (error) {
        this.#log(`skill library: the bundled skill ${name} could not be seeded: ${String(error)}`);
        if (existing !== null) out.push(toSkill(existing));
      } finally {
        removeTree(staging);
      }
    }
    return out;
  }

  /** Pin or unpin a skill. */
  pin(name: string, pinned: boolean): Skill {
    const row = this.#store.setSkillPinned(name, pinned);
    if (row === null) throw notFound(`there is no skill named ${JSON.stringify(name)} in the Skill library`);
    this.#log(`skill library: ${name} is now ${pinned ? "pinned" : "unpinned"}`);
    return toSkill(row);
  }

  /** Remove a skill from the library. A Session that already has its copy keeps it. */
  delete(name: string): void {
    if (this.#store.getSkill(name) === null) {
      throw notFound(`there is no skill named ${JSON.stringify(name)} in the Skill library`);
    }
    this.#store.deleteSkill(name);
    removeTree(skillLibraryDir(this.#home, name));
    this.#log(`skill library: removed ${name}`);
  }

  /**
   * Create a Session's `/skills` view fresh from the library: one directory
   * per skill, copied from the library's pinned copy.
   */
  prepareSession(sessionId: string, skills: readonly Skill[]): void {
    const dir = sessionSkillsDir(this.#home, sessionId);
    removeTree(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      for (const skill of skills) {
        try {
          copySkillFolder(skillLibraryDir(this.#home, skill.name), path.join(dir, skill.name));
        } catch (error) {
          throw this.#skillError(error);
        }
      }
    } catch (error) {
      removeTree(dir);
      throw error;
    }
    if (skills.length > 0) {
      this.#log(`session ${sessionId}: /skills holds ${skills.map((skill) => skill.name).join(", ")}`);
    }
  }

  /**
   * Put one skill's files into a Session's `/skills` view (the runtime install
   * path): its directory is added to the host directory bound into the running
   * Containers, so the files appear inside them at once.
   */
  copyToSession(sessionId: string, skill: Skill): void {
    const dir = sessionSkillsDir(this.#home, sessionId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, skill.name);
    if (fs.existsSync(target)) {
      // Already there: keep it only when it is the same copy (a replay is a
      // no-op; a changed library skill replaces it).
      let same = false;
      try {
        same = hashSkillFolder(target) === skill.contentHash;
      } catch {
        same = false;
      }
      if (same) return;
      removeTree(target);
    }
    try {
      copySkillFolder(skillLibraryDir(this.#home, skill.name), target);
    } catch (error) {
      removeTree(target);
      throw this.#skillError(error);
    }
    this.#log(`session ${sessionId}: /skills now holds ${skill.name}`);
  }

  /** Add a skill to a Session's record (and its view); returns the Session's skills as stored. */
  addSessionSkill(sessionId: string, skill: Skill): SessionSkillRow[] {
    const row = this.#store.getSession(sessionId);
    if (row === null) throw notFound(`no Session ${sessionId}`);
    this.copyToSession(sessionId, skill);
    const index = row.skills.findIndex((entry) => entry.name === skill.name);
    if (index >= 0 && row.skills[index]?.contentHash === skill.contentHash) return row.skills;
    const next = [...row.skills];
    const entry = { name: skill.name, contentHash: skill.contentHash };
    if (index >= 0) next[index] = entry;
    else next.push(entry);
    this.#store.setSessionSkills(sessionId, next);
    return next;
  }

  /**
   * Make sure a Session's `/skills` view holds every skill its record names,
   * restoring a missing directory from the library when the library still
   * holds the same content, and list what is actually there for the Agent's
   * system prompt. Used when a Session starts and when it resumes after a
   * restart.
   */
  ensureSessionSkills(sessionId: string, persisted: readonly SessionSkillRow[]): SkillListing[] {
    const dir = sessionSkillsDir(this.#home, sessionId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const entry of persisted) {
      const target = path.join(dir, entry.name);
      if (fs.existsSync(path.join(target, SKILL_FILE))) continue;
      const library = this.#store.getSkill(entry.name);
      const libraryDir = skillLibraryDir(this.#home, entry.name);
      if (library !== null && library.contentHash === entry.contentHash && fs.existsSync(libraryDir)) {
        try {
          removeTree(target);
          copySkillFolder(libraryDir, target);
          this.#log(`session ${sessionId}: restored the skill ${entry.name} into /skills from the library`);
          continue;
        } catch (error) {
          this.#log(`session ${sessionId}: could not restore the skill ${entry.name}: ${String(error)}`);
          continue;
        }
      }
      this.#log(
        `session ${sessionId}: the skill ${entry.name} is not in the Session's /skills view and the library ` +
          "cannot restore it",
      );
    }
    return this.sessionListing(sessionId, persisted);
  }

  /** What a Session's `/skills` view holds, as its system prompt lists it (available skills only). */
  sessionListing(sessionId: string, persisted: readonly SessionSkillRow[]): SkillListing[] {
    const dir = sessionSkillsDir(this.#home, sessionId);
    const out: SkillListing[] = [];
    for (const entry of persisted) {
      const target = path.join(dir, entry.name);
      if (!fs.existsSync(path.join(target, SKILL_FILE))) continue;
      let description = "";
      try {
        description = readSkillFolder(target).description;
      } catch {
        // A tampered copy still exists: say so with a neutral description.
      }
      if (description === "") description = this.#store.getSkill(entry.name)?.description ?? "(no description)";
      out.push({ name: entry.name, description });
    }
    return out;
  }

  /** Remove a Session's `/skills` view (when the Session ends, aborts or is swept). */
  removeSessionSkills(sessionId: string): void {
    removeTree(sessionSkillsDir(this.#home, sessionId));
  }

  #skillError(error: unknown): FactoryError {
    if (error instanceof SkillValidationError) return invalidSkill(error.message);
    if (error instanceof FactoryError) return error;
    return new FactoryError(500, "internal_error", error instanceof Error ? error.message : String(error));
  }
}

/**
 * Sweep the `/skills` views of every Session that is not being resumed or kept:
 * a Session that ended, failed or aborted while the Factory was down leaves
 * its copy behind otherwise. Returns the Session ids whose view was removed.
 */
export function sweepSessionSkillDirs(home: string, keep: ReadonlySet<string>): string[] {
  const sessionsRoot = path.join(path.resolve(home), "sessions");
  let names: string[];
  try {
    names = fs.readdirSync(sessionsRoot);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (keep.has(name)) continue;
    const dir = path.join(sessionsRoot, name, SESSION_SKILLS_DIR);
    if (!fs.existsSync(dir)) continue;
    removeTree(dir);
    removed.push(name);
  }
  return removed;
}
