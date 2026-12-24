/**
 * The pure parts of the Skill library (ticket 10): SKILL.md frontmatter
 * validation, the skill folder rules (regular files only, caps, names), the
 * content hash, the skills section of a system prompt and the `skills` CLI
 * runner with a fake `skills` binary on a temporary PATH — no network.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { systemPromptFor, skillsSection } from "../src/sessions/environment-prompt.ts";
import {
  SKILLS_CLI_OUTPUT_CAP,
  SKILLS_CLI_PACKAGE,
  SkillsCliUnavailableError,
  createSkillsCli,
  installedFromCliOutput,
  parseSkillsCliJson,
  readSkillsLock,
  skillsAddArgs,
  skillsCliCommand,
  skillsCliEnv,
} from "../src/skills/cli.ts";
import {
  SKILL_LIMITS,
  copySkillFolder,
  hashSkillFolder,
  isValidSkillName,
  parseSkillFrontmatter,
  readSkillFolder,
} from "../src/skills/skill-files.ts";
import { sweepSessionSkillDirs } from "../src/skills/service.ts";
import type { Environment } from "../src/schema.ts";
import { readFakeSkillsCalls, writeFakeSkillsCli, writeSkill } from "./helpers/skills.ts";

const ENVIRONMENT: Environment = {
  id: "default",
  name: "default",
  description: "An Environment for tests.",
  dockerfile: "FROM debian:stable-slim\n",
  cachePaths: [],
  nestedPodman: false,
  limits: { memoryMb: null, cpus: null, pids: null },
  builtIn: true,
  image: null,
  imageId: null,
  dockerfileHash: "hash",
  builtHash: null,
  built: false,
  builtAt: null,
  buildLog: "",
  buildError: null,
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
};

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("SKILL.md frontmatter needs a valid name and a description, and nothing else", () => {
  const ok = parseSkillFrontmatter(
    "---\nname: demo-skill\ndescription: Does the demo thing.\nlicense: MIT\n---\n\n# Demo\n",
  );
  assert.equal(ok.name, "demo-skill");
  assert.equal(ok.description, "Does the demo thing.");
  assert.equal(ok.fields.license, "MIT");

  // CRLF, quoted values, a folded block scalar, comments, nested blocks ignored.
  const folded = parseSkillFrontmatter(
    '---\r\n# a comment\r\nname: "quoted-skill"\r\ndescription: >\r\n  A long description\r\n  over two lines.\r\nmetadata:\r\n  owner: someone\r\n---\r\nbody\r\n',
  );
  assert.equal(folded.name, "quoted-skill");
  assert.equal(folded.description, "A long description over two lines.");
  const literal = parseSkillFrontmatter("---\nname: a-b\ndescription: |\n  line one\n  line two\n---\n");
  assert.equal(literal.description, "line one line two");

  const rejects: Array<[string, RegExp]> = [
    ["# no frontmatter\n", /must start with YAML frontmatter/],
    ["---\nname: a-b\ndescription: x\n", /unterminated frontmatter/],
    ["---\ndescription: x\n---\n", /has no name/],
    ["---\nname: a-b\n---\n", /has no description/],
    ["---\nname: ../evil\ndescription: x\n---\n", /safe path segment/],
    ["---\nname: Upper\ndescription: x\n---\n", /safe path segment/],
    ["---\nname: a/b\ndescription: x\n---\n", /safe path segment/],
    ["---\nname: a..b\ndescription: x\n---\n", /safe path segment/],
    [`---\nname: a-b\ndescription: ${"x".repeat(1025)}\n---\n`, /cap is 1024/],
  ];
  for (const [text, pattern] of rejects) {
    assert.throws(() => parseSkillFrontmatter(text), pattern, JSON.stringify(text.slice(0, 60)));
  }
});

test("a skill name is one safe path segment", () => {
  for (const good of ["a", "demo-skill", "skill_1", "x.y", "0abc", "a".repeat(64)]) {
    assert.equal(isValidSkillName(good), true, good);
  }
  for (const bad of ["", ".", "..", "..", "../evil", "a/b", "a\\b", "-a", ".hidden", "Upper", "a b", "a..b", "a".repeat(65), 5]) {
    assert.equal(isValidSkillName(bad), false, String(bad));
  }
});

test("a skill folder is copied with only regular files and directories, within the caps, and hashed by content", (t) => {
  const dir = tempDir(t, "pat-a-mat-skill-files-");
  const source = path.join(dir, "source");
  writeSkill(source, "demo-skill", "Does the demo thing.");
  fs.mkdirSync(path.join(source, "sub"));
  fs.writeFileSync(path.join(source, "sub", "guide.md"), "guide\n");
  fs.chmodSync(path.join(source, "sub", "guide.md"), 0o644);

  const a = path.join(dir, "copy-a");
  const b = path.join(dir, "copy-b");
  const stats = copySkillFolder(source, a);
  assert.deepEqual(stats, { files: 2, directories: 1, bytes: fs.statSync(path.join(source, "SKILL.md")).size + 6 });
  copySkillFolder(source, b);
  const hashA = hashSkillFolder(a);
  const hashB = hashSkillFolder(b);
  assert.match(hashA, /^[0-9a-f]{64}$/);
  assert.equal(hashA, hashB, "the same files give the same hash");
  assert.equal(readSkillFolder(a).name, "demo-skill");
  assert.equal(readSkillFolder(a).description, "Does the demo thing.");
  // A change in content or in the set of files changes the hash.
  fs.appendFileSync(path.join(a, "sub", "guide.md"), "more\n");
  assert.notEqual(hashSkillFolder(a), hashA);
  fs.rmSync(path.join(b, "sub", "guide.md"));
  assert.notEqual(hashSkillFolder(b), hashA);

  // A folder without SKILL.md is not a skill.
  const noSkill = path.join(dir, "no-skill");
  fs.mkdirSync(noSkill);
  fs.writeFileSync(path.join(noSkill, "README.md"), "nothing here\n");
  assert.throws(() => readSkillFolder(noSkill), /holds no SKILL\.md/);
});

test("a skill folder holding a symlink, a special file or too much content is refused", (t) => {
  const dir = tempDir(t, "pat-a-mat-skill-reject-");

  // A symlink that escapes the folder (and any symlink) is refused.
  const linked = path.join(dir, "linked");
  writeSkill(linked, "linked-skill", "Has a link.");
  fs.symlinkSync("/etc/passwd", path.join(linked, "escape.txt"));
  assert.throws(() => copySkillFolder(linked, path.join(dir, "linked-out")), /symbolic link \(escape\.txt\)/);
  // ... and a symlink that only points inside the folder is refused too.
  const inner = path.join(dir, "inner");
  writeSkill(inner, "inner-skill", "Has an inner link.");
  fs.writeFileSync(path.join(inner, "real.txt"), "real\n");
  fs.symlinkSync("real.txt", path.join(inner, "alias.txt"));
  assert.throws(() => copySkillFolder(inner, path.join(dir, "inner-out")), /symbolic link \(alias\.txt\)/);
  // A SKILL.md that is itself a symlink is refused as well.
  const skillLink = path.join(dir, "skill-link");
  fs.mkdirSync(skillLink);
  fs.symlinkSync("/etc/hostname", path.join(skillLink, "SKILL.md"));
  assert.throws(() => readSkillFolder(skillLink), /SKILL\.md is a symbolic link/);

  // A fifo is not a regular file.
  const fifoDir = path.join(dir, "fifo-skill");
  writeSkill(fifoDir, "fifo-skill", "Has a fifo.");
  execFileSync("mkfifo", [path.join(fifoDir, "pipe")]);
  assert.throws(() => copySkillFolder(fifoDir, path.join(dir, "fifo-out")), /special file \(pipe\)/);

  // Too many files.
  const many = path.join(dir, "many-files");
  writeSkill(many, "many-files", "Too many files.");
  for (let index = 0; index < SKILL_LIMITS.maxFiles; index += 1) {
    fs.writeFileSync(path.join(many, `f${String(index)}.txt`), "");
  }
  assert.throws(() => copySkillFolder(many, path.join(dir, "many-out")), /more than 500 files/);

  // One file over the per-file cap.
  const big = path.join(dir, "big-file");
  writeSkill(big, "big-file", "One large file.");
  fs.writeFileSync(path.join(big, "huge.bin"), Buffer.alloc(SKILL_LIMITS.maxFileBytes + 1));
  assert.throws(() => copySkillFolder(big, path.join(dir, "big-out")), /at most 8388608 bytes/);

  // Too much content in total.
  const total = path.join(dir, "total-bytes");
  writeSkill(total, "total-bytes", "Too much content.");
  for (const name of ["a.bin", "b.bin", "c.bin"]) {
    fs.writeFileSync(path.join(total, name), Buffer.alloc(6 * 1024 * 1024));
  }
  assert.throws(() => copySkillFolder(total, path.join(dir, "total-out")), /more than 16777216 bytes/);

  // A frontmatter name that tries to leave the folder is refused.
  const evil = path.join(dir, "evil-name");
  writeSkill(evil, "../evil", "Tries to escape.");
  assert.throws(() => readSkillFolder(evil), /safe path segment/);
});

test("the skills section lists name, description and SKILL.md path; an empty Session says nothing", () => {
  assert.equal(skillsSection([]), null);
  const section = skillsSection([
    { name: "alpha", description: "Does alpha." },
    { name: "beta", description: "Does beta." },
  ]);
  assert.ok(section !== null);
  assert.match(section, /## Skills/);
  assert.match(section, /read-only, at \/skills/);
  assert.ok(section.includes("- alpha: Does alpha. — /skills/alpha/SKILL.md"));
  assert.ok(section.includes("- beta: Does beta. — /skills/beta/SKILL.md"));

  const environment = ENVIRONMENT;
  const without = systemPromptFor("ROLE PROMPT", environment);
  assert.equal(without.includes("## Skills"), false);
  const withSkills = systemPromptFor("ROLE PROMPT", environment, [{ name: "alpha", description: "Does alpha." }]);
  assert.match(withSkills, /ROLE PROMPT/);
  assert.match(withSkills, /## Environment/);
  assert.match(withSkills, /## Skills\n\nThese skills are installed/);
  assert.ok(withSkills.includes("- alpha: Does alpha. — /skills/alpha/SKILL.md"));
});

test("the skills CLI argv is an array with a validated shape, and never a shell", (t) => {
  assert.deepEqual(skillsAddArgs({ ref: "anthropics/skills", skill: "brand-guidelines" }), [
    "add",
    "anthropics/skills",
    "--skill",
    "brand-guidelines",
    "-y",
    "--copy",
    "--agent",
    "claude-code",
    "--json",
    "--no-telemetry",
  ]);
  assert.deepEqual(skillsAddArgs({ ref: "notion" }), [
    "add",
    "notion",
    "-y",
    "--copy",
    "--agent",
    "claude-code",
    "--json",
    "--no-telemetry",
  ]);

  const dir = tempDir(t, "pat-a-mat-skills-cli-");
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "calls.jsonl");
  writeFakeSkillsCli(binDir, logFile);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
  delete env.PAT_A_MAT_SKILLS_CLI;
  assert.deepEqual(skillsCliCommand(env), { command: path.join(binDir, "skills"), prefixArgs: [] });

  // The child's environment is an allow-list: no daemon Secret or token.
  const childEnv = skillsCliEnv({ PATH: "/bin", HOME: "/home/x", PAT_A_MAT_TOKEN: "pat_secret", OPENAI_API_KEY: "sk-x" });
  assert.equal(childEnv.PAT_A_MAT_TOKEN, undefined);
  assert.equal(childEnv.OPENAI_API_KEY, undefined);
  assert.equal(childEnv.PATH, "/bin");
  assert.equal(childEnv.NO_COLOR, "1");

  const cli = createSkillsCli({ env });
  const workdir = path.join(dir, "work");
  fs.mkdirSync(workdir);
  return (async () => {
    // A ref with shell metacharacters stays one argv element.
    const ref = "owner/repo; echo pwned $(id)";
    const run = await cli.add({ ref, skill: "demo-skill" }, { cwd: workdir });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(run.spawnError, null);
    assert.equal(run.timedOut, false);
    const calls = readFakeSkillsCalls(logFile);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.cwd, workdir);
    assert.deepEqual(calls[0]?.argv, skillsAddArgs({ ref, skill: "demo-skill" }));
    assert.equal(calls[0]?.argv[1], ref, "the whole ref is one argument; no shell split it");
    // The CLI's JSON output and lockfile parse.
    const installed = installedFromCliOutput(run.stdout);
    assert.equal(installed.length, 1);
    assert.equal(installed[0]?.name, "demo-skill");
    assert.equal(installed[0]?.status, "installed");
    assert.ok(installed[0]?.path !== null && fs.existsSync(installed[0]?.path as string));
    const lock = readSkillsLock(workdir);
    assert.equal(lock.length, 1);
    assert.equal(lock[0]?.commit, "lock-commit-demo-skill");
  })();
});

test("skills CLI resolution, failures, timeout and unavailability", async (t) => {
  const dir = tempDir(t, "pat-a-mat-skills-cli2-");
  const emptyBin = path.join(dir, "empty-bin");
  fs.mkdirSync(emptyBin);

  // No skills and no npx: unavailable.
  assert.equal(skillsCliCommand({ PATH: emptyBin }), null);
  const missing = createSkillsCli({ env: { PATH: emptyBin } });
  await assert.rejects(
    () => missing.add({ ref: "owner/repo" }, { cwd: dir }),
    (error: unknown) => error instanceof SkillsCliUnavailableError && /skills.*CLI is not available/.test(error.message),
  );

  // An explicit PAT_A_MAT_SKILLS_CLI that does not exist is unavailable too.
  assert.equal(skillsCliCommand({ PATH: emptyBin, PAT_A_MAT_SKILLS_CLI: path.join(dir, "nope") }), null);

  // npx is the fallback with the pinned package.
  const npxBin = path.join(dir, "npx-bin");
  fs.mkdirSync(npxBin);
  fs.writeFileSync(path.join(npxBin, "npx"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.deepEqual(skillsCliCommand({ PATH: npxBin }), {
    command: path.join(npxBin, "npx"),
    prefixArgs: ["-y", SKILLS_CLI_PACKAGE],
  });

  // An explicit PAT_A_MAT_SKILLS_CLI wins over PATH.
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "calls.jsonl");
  const fake = writeFakeSkillsCli(binDir, logFile);
  assert.deepEqual(skillsCliCommand({ PATH: `${binDir}:${npxBin}`, PAT_A_MAT_SKILLS_CLI: fake }), {
    command: fake,
    prefixArgs: [],
  });

  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
  delete env.PAT_A_MAT_SKILLS_CLI;
  const cli = createSkillsCli({ env });

  // A non-zero exit is a result, not a throw, with its output captured.
  const failed = await cli.add({ ref: "fail/repo" }, { cwd: dir });
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stderr, /repository fail\/repo not found/);

  // A hanging CLI is killed at the timeout.
  const quick = createSkillsCli({ env, timeoutMs: 250 });
  const start = Date.now();
  const timedOut = await quick.add({ ref: "slow/repo" }, { cwd: dir });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.exitCode, null);
  assert.ok(Date.now() - start < 4000, "the timeout killed the CLI, not its own 5 s sleep");

  // Output is capped.
  const capped = await cli.add({ ref: "empty/repo" }, { cwd: dir });
  assert.equal(capped.exitCode, 0);
  assert.ok(capped.stdout.length <= SKILLS_CLI_OUTPUT_CAP);
});

test("skills CLI output and lockfile parsing tolerate what the CLI writes", () => {
  assert.deepEqual(parseSkillsCliJson('[{"name":"a"}]'), [{ name: "a" }]);
  assert.deepEqual(parseSkillsCliJson('  [\n{"name":"a"}\n]\n'), [{ name: "a" }]);
  assert.deepEqual(parseSkillsCliJson('some notice\n[{"name":"b"}]\ntrailing'), [{ name: "b" }]);
  assert.equal(parseSkillsCliJson("not json"), null);
  assert.equal(parseSkillsCliJson(""), null);
  assert.deepEqual(parseSkillsCliJson('{"name":"a"}'), null);

  const installed = installedFromCliOutput(
    '[{"name":"a","status":"installed","path":"/tmp/a","hash":"h","source":"o/r"},{"nope":1},3]',
  );
  assert.deepEqual(installed, [
    { name: "a", status: "installed", source: "o/r", ref: null, hash: "h", path: "/tmp/a" },
  ]);
  assert.deepEqual(installedFromCliOutput("garbage"), []);

  assert.deepEqual(readSkillsLock("/nonexistent-dir-for-skills-lock"), []);
});

test("sweeping removes the /skills view of every Session that is not kept", (t) => {
  const home = tempDir(t, "pat-a-mat-skill-sweep-");
  const make = (id: string, withSkills: boolean): string => {
    const dir = path.join(home, "sessions", id, "skills", "demo");
    if (withSkills) writeSkill(dir, "demo", "Demo.");
    return dir;
  };
  const kept = make("ses_keep", true);
  make("ses_dead", true);
  const alreadyGone = path.join(home, "sessions", "ses_none", "scratch");
  fs.mkdirSync(alreadyGone, { recursive: true });
  const removed = sweepSessionSkillDirs(home, new Set(["ses_keep"]));
  assert.deepEqual(removed, ["ses_dead"]);
  assert.equal(fs.existsSync(path.join(kept, "SKILL.md")), true, "the kept Session's view stays");
  assert.equal(fs.existsSync(path.join(home, "sessions", "ses_dead", "skills")), false, "the dead Session's view is gone");
  assert.equal(fs.existsSync(alreadyGone), true, "a Session without a view is left alone");
});
