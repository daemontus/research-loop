/**
 * Test helpers for the Skill library (ticket 10): build a local skill folder
 * fixture, and write a fake `skills` CLI (a Node script) that stands in for
 * the real one on a temporary PATH — no test ever reaches skills.sh or the
 * network.
 */
import fs from "node:fs";
import path from "node:path";

import { getJson } from "./daemon.ts";

/** Write a SKILL.md (frontmatter + body) into `dir`. */
export function writeSkill(
  dir: string,
  name: string,
  description: string,
  body: string = `# ${name}\n\nInstructions for the ${name} skill.\n`,
): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`,
  );
}

/** Options for a local skill folder fixture. */
export interface SkillFixtureOptions {
  /** The skill's name (also its frontmatter name). */
  name?: string;
  /** The description line. */
  description?: string;
  /** Extra files, relative path -> text content. */
  files?: Record<string, string>;
}

/**
 * Create a local skill folder under `root` (a directory named after the skill
 * unless `folder` says otherwise) and return its absolute path.
 */
export function makeSkillFolder(
  root: string,
  options: SkillFixtureOptions & { folder?: string } = {},
): string {
  const name = options.name ?? "demo-skill";
  const description = options.description ?? `The ${name} skill: how to do the ${name} thing.`;
  const dir = path.join(root, options.folder ?? name);
  writeSkill(dir, name, description);
  for (const [relative, content] of Object.entries(options.files ?? { "reference.md": `Reference for ${name}.\n` })) {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

/** What the fake `skills` CLI logged for one invocation. */
export interface FakeSkillsCall {
  argv: string[];
  cwd: string;
}

/** The path of the fake `skills` executable written into `binDir`. */
export function writeFakeSkillsCli(binDir: string, logFile: string): string {
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, "skills");
  const script = `#!${process.execPath}
// A fake \`skills\` CLI for the offline tests: it never touches skills.sh.
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const log = ${JSON.stringify(logFile)};
fs.appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");

const cmd = argv[0];
const ref = argv[1] ?? "";
const skillAt = argv.indexOf("--skill");
const selector = skillAt >= 0 ? argv[skillAt + 1] : undefined;

function skillMd(name, description) {
  return \`---\\nname: \${name}\\ndescription: \${description}\\n---\\n\\n# \${name}\\n\\nThe fake CLI installed this skill from \${ref}.\\n\`;
}

function install(name, extra = {}) {
  const dir = path.join(process.cwd(), ".claude", "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  const description = \`Fake CLI skill \${name} from \${ref}.\`;
  fs.writeFileSync(path.join(dir, "SKILL.md"), skillMd(name, description));
  for (const [relative, content] of Object.entries(extra)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return {
    name,
    status: "installed",
    source: ref,
    ref: null,
    hash: "cli-hash-" + name,
    path: dir,
    scope: "project",
    agents: ["Claude Code"],
    mode: "copy",
  };
}

function writeLock(entries) {
  const skills = {};
  for (const entry of entries) {
    skills[entry.name] = {
      commit: "lock-commit-" + entry.name,
      computedHash: "cli-hash-" + entry.name,
      installMode: "copy",
      skillPath: "skills/" + entry.name + "/SKILL.md",
      source: ref,
      sourceType: "github",
    };
  }
  fs.writeFileSync(
    path.join(process.cwd(), "skills-lock.json"),
    JSON.stringify({ skills, version: 2 }, null, 2),
  );
}

if (cmd !== "add") {
  process.stderr.write("fake skills: only add is implemented\\n");
  process.exit(2);
}

if (ref === "slow/repo") {
  setTimeout(() => process.exit(0), 5000);
} else if (ref === "fail/repo") {
  process.stderr.write("fake skills: repository fail/repo not found\\n");
  process.exit(1);
} else if (ref === "outside/repo") {
  process.stdout.write(JSON.stringify([{ name: "outside", status: "installed", path: "/etc" }]) + "\\n");
} else if (ref === "multi/repo") {
  const a = install("alpha-one");
  const b = install("beta-two");
  writeLock([a, b]);
  process.stdout.write(JSON.stringify([a, b]) + "\\n");
} else if (ref === "badfront/repo") {
  const dir = path.join(process.cwd(), ".claude", "skills", "bad-front");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\\nname: bad-front\\n---\\n\\nno description\\n");
  process.stdout.write(
    JSON.stringify([{ name: "bad-front", status: "installed", path: dir, hash: "h" }]) + "\\n",
  );
} else if (ref === "empty/repo") {
  process.stdout.write("[]\\n");
} else if (ref === "badjson/repo") {
  process.stdout.write("not json at all\\n");
} else {
  const name = selector ?? ref.split("/").pop() ?? "skill";
  const entry = install(name, { "notes.txt": \`notes for \${name} from \${ref}\\n\` });
  writeLock([entry]);
  process.stdout.write(JSON.stringify([entry]) + "\\n");
}
`;
  fs.writeFileSync(file, script, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

/** Read the invocations the fake `skills` CLI logged. */
export function readFakeSkillsCalls(logFile: string): FakeSkillsCall[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as FakeSkillsCall);
}

/**
 * The names in a daemon's Skill library right now, sorted. Since ticket 30 a
 * fresh library is not empty: the bundled `github` skill is seeded on start,
 * so tests that mean "no skill of the Operator's" check against this list
 * rather than against `{ skills: [] }`.
 */
export async function librarySkillNames(daemon: { url: string; token: string }): Promise<string[]> {
  const response = await getJson(`${daemon.url}/api/skills`, daemon.token);
  if (response.status !== 200) throw new Error(`GET /api/skills answered ${response.status}`);
  const body = response.body as { skills: Array<{ name: string }> };
  return body.skills.map((skill) => skill.name).sort();
}
