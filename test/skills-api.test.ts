/**
 * The Skill library's REST API against a real daemon, entirely offline:
 *
 * - a local skill folder is installed, listed, pinned, replaced only when
 *   repinned, unpinned and removed;
 * - unusable folders are refused with `400 invalid_skill` and leave nothing
 *   behind (a symlink, a frontmatter name that would escape the library, a
 *   missing description, a folder without SKILL.md);
 * - installing from skills.sh runs the `skills` CLI on the host with an argv
 *   array — a **fake** `skills` binary on a temporary PATH stands in for it,
 *   so no test touches the network — and records the resolved version from
 *   the CLI's lockfile;
 * - the CLI's failures, its output and its reported install path are checked
 *   (`502 skill_install_failed`), a missing CLI is `503 skills_cli_unavailable`;
 * - launching with an unknown skill is `400 unknown_skill` before anything is
 *   created, and a malformed skill name is `400 invalid_request`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { ApiError, Skill as SkillSchema, type Skill } from "../src/schema.ts";
import { getJson, postJson, putJson, sendMethod, startDaemonProcess } from "./helpers/daemon.ts";
import { librarySkillNames, makeSkillFolder, readFakeSkillsCalls, writeFakeSkillsCli, writeSkill } from "./helpers/skills.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function skillOf(body: unknown): Skill {
  assert.ok(Value.Check(SkillSchema, body), `a Skill body: ${JSON.stringify(body)}`);
  return body as Skill;
}

async function expectError(
  response: { status: number; body: unknown },
  status: number,
  code: string,
): Promise<{ message: string }> {
  assert.equal(response.status, status, `expected ${status} ${code}: ${JSON.stringify(response.body)}`);
  assert.ok(Value.Check(ApiError, response.body), "every failure uses the ApiError body");
  const body = response.body as { error: { code: string; message: string } };
  assert.equal(body.error.code, code, JSON.stringify(response.body));
  return { message: body.error.message };
}

/** A daemon whose PATH has the fake `skills` CLI first. */
async function daemonWithFakeCli(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: { extraEnv?: Record<string, string>; withCli?: boolean } = {},
): Promise<{ daemon: Awaited<ReturnType<typeof startDaemonProcess>>; logFile: string; marker: string }> {
  const dir = tempDir(t, "pat-a-mat-skills-fake-");
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "calls.jsonl");
  const marker = path.join(dir, "marker-should-not-exist");
  if (options.withCli !== false) writeFakeSkillsCli(binDir, logFile);
  const daemon = await startDaemonProcess({
    env: {
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      ...(options.extraEnv ?? {}),
    },
  });
  t.after(() => daemon.stop());
  return { daemon, logFile, marker };
}

test("a local skill is installed, listed, pinned, replaced only when repinned, unpinned and removed", async (t) => {
  const fixtures = tempDir(t, "pat-a-mat-skill-fixtures-");
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const folder = makeSkillFolder(fixtures, {
    name: "demo-skill",
    description: "The demo skill: how to demo.",
    files: { "README.md": "Read me.\n", "docs/guide.md": "A guide.\n" },
  });

  // A fresh library holds the Factory's own bundled skill (ticket 30) and no
  // skill of the Operator's.
  assert.deepEqual(await librarySkillNames(daemon), ["github"]);

  const installed = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "local", path: folder },
  });
  assert.equal(installed.status, 201, JSON.stringify(installed.body));
  const skill = skillOf(installed.body);
  assert.equal(skill.name, "demo-skill");
  assert.equal(skill.description, "The demo skill: how to demo.");
  assert.deepEqual(skill.source, { kind: "local", ref: path.resolve(folder) });
  assert.equal(skill.version, skill.contentHash, "a local skill's version is its content hash");
  assert.match(skill.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(skill.pinned, false);
  assert.equal(installed.headers.get("location"), "/api/skills/demo-skill");
  // The library holds a copy of every regular file.
  const library = path.join(daemon.home, "skills", "demo-skill");
  assert.equal(fs.readFileSync(path.join(library, "SKILL.md"), "utf8"), fs.readFileSync(path.join(folder, "SKILL.md"), "utf8"));
  assert.equal(fs.readFileSync(path.join(library, "docs", "guide.md"), "utf8"), "A guide.\n");

  const listed = await getJson(`${daemon.url}/api/skills`, daemon.token);
  assert.equal(listed.status, 200);
  assert.deepEqual(
    (listed.body as { skills: Skill[] }).skills.filter((entry) => entry.name !== "github"),
    [skill],
    "the library holds the new skill beside the Factory's bundled one",
  );
  const one = await getJson(`${daemon.url}/api/skills/demo-skill`, daemon.token);
  assert.equal(one.status, 200);
  assert.deepEqual(skillOf(one.body), skill);

  // Pin it.
  const pinned = await putJson(`${daemon.url}/api/skills/demo-skill/pin`, daemon.token, { pinned: true });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.equal(skillOf(pinned.body).pinned, true);
  assert.equal(skillOf(pinned.body).contentHash, skill.contentHash, "pinning changes no content");

  // Changing the local folder and installing again is refused while pinned.
  writeSkill(folder, "demo-skill", "The demo skill, version two.");
  const refused = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "local", path: folder },
  });
  const refusal = await expectError(refused, 409, "skill_pinned");
  assert.match(refusal.message, /pinned; pass repin: true/);
  assert.equal((await getJson(`${daemon.url}/api/skills/demo-skill`, daemon.token)).body !== null, true);
  assert.equal(skillOf((await getJson(`${daemon.url}/api/skills/demo-skill`, daemon.token)).body).description, "The demo skill: how to demo.");

  // With repin: true it is replaced, and stays pinned.
  const replaced = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "local", path: folder },
    repin: true,
  });
  assert.equal(replaced.status, 201, JSON.stringify(replaced.body));
  const second = skillOf(replaced.body);
  assert.notEqual(second.contentHash, skill.contentHash);
  assert.equal(second.description, "The demo skill, version two.");
  assert.equal(second.pinned, true, "repinning keeps the pin");
  assert.equal(second.installedAt, skill.installedAt, "the install time is when it first entered the library");
  assert.equal(fs.readFileSync(path.join(library, "SKILL.md"), "utf8").includes("version two"), true);

  // Unpin, then a plain install replaces it again.
  const unpinned = await putJson(`${daemon.url}/api/skills/demo-skill/pin`, daemon.token, { pinned: false });
  assert.equal(skillOf(unpinned.body).pinned, false);
  writeSkill(folder, "demo-skill", "The demo skill, version three.");
  const third = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "local", path: folder },
  });
  assert.equal(third.status, 201, JSON.stringify(third.body));
  assert.equal(skillOf(third.body).description, "The demo skill, version three.");

  // Installing with pin: true pins it from the start.
  const pinnedAtInstall = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "local", path: folder },
    pin: true,
    repin: true,
  });
  assert.equal(pinnedAtInstall.status, 201, JSON.stringify(pinnedAtInstall.body));
  assert.equal(skillOf(pinnedAtInstall.body).pinned, true);

  // Removing takes it out of the library.
  const removed = await sendMethod(`${daemon.url}/api/skills/demo-skill`, daemon.token, "DELETE");
  assert.equal(removed.status, 204);
  assert.equal(fs.existsSync(library), false);
  await expectError(await getJson(`${daemon.url}/api/skills/demo-skill`, daemon.token), 404, "not_found");
  await expectError(await sendMethod(`${daemon.url}/api/skills/demo-skill`, daemon.token, "DELETE"), 404, "not_found");
  assert.deepEqual(await librarySkillNames(daemon), ["github"], "only the bundled skill is left");
  // Wrong methods are 405s, not 404s.
  const patched = await sendMethod(`${daemon.url}/api/skills`, daemon.token, "PUT");
  assert.equal(patched.status, 405);
  assert.equal((patched.body as { error: { code: string } }).error.code, "method_not_allowed");
});

test("unusable skill folders are refused with invalid_skill and leave nothing behind", async (t) => {
  const fixtures = tempDir(t, "pat-a-mat-skill-bad-");
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const cases: Array<{ label: string; build: () => string | Promise<string>; pattern: RegExp }> = [
    {
      label: "no SKILL.md",
      build: () => {
        const dir = path.join(fixtures, "no-md");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "README.md"), "nothing\n");
        return dir;
      },
      pattern: /holds no SKILL\.md/,
    },
    {
      label: "symlink escaping the folder",
      build: () => {
        const dir = makeSkillFolder(fixtures, { folder: "symlink", name: "symlink-skill" });
        fs.symlinkSync("/etc/passwd", path.join(dir, "escape.txt"));
        return dir;
      },
      pattern: /symbolic link/,
    },
    {
      label: "frontmatter name with ..",
      build: () => {
        const dir = path.join(fixtures, "evil");
        writeSkill(dir, "../evil", "Tries to escape.");
        return dir;
      },
      pattern: /safe path segment/,
    },
    {
      label: "missing description",
      build: () => {
        const dir = path.join(fixtures, "no-description");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: no-description\n---\n\nbody\n");
        return dir;
      },
      pattern: /has no description/,
    },
    {
      label: "no frontmatter",
      build: () => {
        const dir = path.join(fixtures, "no-frontmatter");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "SKILL.md"), "# Just markdown\n");
        return dir;
      },
      pattern: /must start with YAML frontmatter/,
    },
    {
      label: "a file, not a directory",
      build: () => {
        const file = path.join(fixtures, "a-file.txt");
        fs.writeFileSync(file, "not a skill\n");
        return file;
      },
      pattern: /is not a directory/,
    },
    {
      label: "a folder that does not exist",
      build: () => path.join(fixtures, "does-not-exist"),
      pattern: /there is no folder/,
    },
  ];

  for (const item of cases) {
    const target = await item.build();
    const response = await postJson(`${daemon.url}/api/skills`, daemon.token, {
      source: { kind: "local", path: target },
    });
    const failure = await expectError(response, 400, "invalid_skill");
    assert.match(failure.message, item.pattern, item.label);
    assert.deepEqual(await librarySkillNames(daemon), ["github"], `${item.label}: only the bundled skill is there`);
    const leftovers = fs.existsSync(path.join(daemon.home, "skills"))
      ? fs.readdirSync(path.join(daemon.home, "skills")).filter((name) => !name.startsWith(".") && name !== "github")
      : [];
    assert.deepEqual(leftovers, [], `${item.label}: no library copy was left`);
  }

  // A malformed body is invalid_request.
  await expectError(
    await postJson(`${daemon.url}/api/skills`, daemon.token, { source: { kind: "local", path: "" } }),
    400,
    "invalid_request",
  );
  await expectError(await postJson(`${daemon.url}/api/skills`, daemon.token, {}), 400, "invalid_request");
  await expectError(
    await postJson(`${daemon.url}/api/skills`, daemon.token, { source: { kind: "bundled", ref: "x" } }),
    400,
    "invalid_request",
  );
});

test("launching with an unknown or malformed skill is a 400 before anything is created", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const unknown = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Use a skill that is not there.",
    model: "faux/m1",
    skills: ["not-in-the-library"],
  });
  const failure = await expectError(unknown, 400, "unknown_skill");
  assert.match(failure.message, /no skill named "not-in-the-library"/);
  assert.deepEqual((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body, { sessions: [] });
  assert.equal(fs.existsSync(path.join(daemon.home, "sessions")), false, "no Session directory was made");

  const malformed = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Use a malformed skill name.",
    model: "faux/m1",
    skills: ["../evil"],
  });
  await expectError(malformed, 400, "invalid_request");
  assert.deepEqual((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body, { sessions: [] });
});

test("installing from skills.sh runs the skills CLI with an argv array and records the resolved version", async (t) => {
  const { daemon, logFile, marker } = await daemonWithFakeCli(t);

  const installed = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "skills.sh", ref: "owner/repo", skill: "demo-skill" },
  });
  assert.equal(installed.status, 201, JSON.stringify(installed.body));
  const skill = skillOf(installed.body);
  assert.equal(skill.name, "demo-skill");
  assert.equal(skill.description, "Fake CLI skill demo-skill from owner/repo.");
  assert.deepEqual(skill.source, { kind: "skills.sh", ref: "owner/repo", skill: "demo-skill" });
  assert.equal(skill.version, "lock-commit-demo-skill", "the resolved version is the CLI lockfile's commit");
  assert.equal(skill.pinned, false);
  const library = path.join(daemon.home, "skills", "demo-skill");
  assert.equal(fs.existsSync(path.join(library, "SKILL.md")), true);
  assert.equal(fs.readFileSync(path.join(library, "notes.txt"), "utf8"), "notes for demo-skill from owner/repo\n");

  const calls = readFakeSkillsCalls(logFile);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.argv, [
    "add",
    "owner/repo",
    "--skill",
    "demo-skill",
    "-y",
    "--copy",
    "--agent",
    "claude-code",
    "--json",
    "--no-telemetry",
  ]);
  // The CLI ran in a throw-away working directory under the data directory, now gone.
  const cwd = calls[0]?.cwd as string;
  assert.equal(cwd.startsWith(path.join(daemon.home, "tmp", "skill-install-")), true, cwd);
  assert.equal(fs.existsSync(cwd), false, "the CLI's working directory was removed");
  assert.deepEqual(
    fs.readdirSync(path.join(daemon.home, "tmp")),
    [],
    "nothing is left in the data directory's tmp",
  );

  // A ref with shell metacharacters stays a single argv element and runs no shell.
  const shellRef = `owner/repo; touch ${marker} $(id)`;
  const shellInstall = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "skills.sh", ref: shellRef, skill: "shell-skill" },
  });
  assert.equal(shellInstall.status, 201, JSON.stringify(shellInstall.body));
  assert.equal(fs.existsSync(marker), false, "no shell ran the ref: the marker file was never created");
  const shellCall = readFakeSkillsCalls(logFile)[1];
  assert.equal(shellCall?.argv[1], shellRef, "the whole ref is one argument");

  // A skill installed from skills.sh can be pinned like any other.
  const pinned = await putJson(`${daemon.url}/api/skills/shell-skill/pin`, daemon.token, { pinned: true });
  assert.equal(skillOf(pinned.body).pinned, true);
});

test("the skills CLI's failures, output and reported path are checked, and a missing CLI is a 503", async (t) => {
  const { daemon, logFile } = await daemonWithFakeCli(t);

  const failed = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "skills.sh", ref: "fail/repo" },
  });
  const failedBody = await expectError(failed, 502, "skill_install_failed");
  assert.match(failedBody.message, /exit code 1/);
  assert.match(failedBody.message, /repository fail\/repo not found/);

  const empty = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "skills.sh", ref: "empty/repo" },
  });
  assert.match((await expectError(empty, 502, "skill_install_failed")).message, /reported no installed skill/);

  const garbage = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "skills.sh", ref: "badjson/repo" },
  });
  assert.match((await expectError(garbage, 502, "skill_install_failed")).message, /reported no installed skill/);

  const outside = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "skills.sh", ref: "outside/repo" },
  });
  assert.match(
    (await expectError(outside, 502, "skill_install_failed")).message,
    /outside its working directory/,
    "a reported install path outside the throw-away working directory is refused",
  );

  const multiple = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "skills.sh", ref: "multi/repo" },
  });
  assert.match(
    (await expectError(multiple, 502, "skill_install_failed")).message,
    /installed 2 skills \(alpha-one, beta-two\); name one skill/,
  );

  const badInstall = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "skills.sh", ref: "badfront/repo" },
  });
  assert.match(
    (await expectError(badInstall, 400, "invalid_skill")).message,
    /has no description/,
    "what the CLI installed is validated like any other skill",
  );

  // Nothing failed left a library entry or a temp directory behind (the
  // Factory's bundled skill is the only entry there).
  assert.deepEqual(await librarySkillNames(daemon), ["github"]);
  assert.deepEqual(fs.readdirSync(path.join(daemon.home, "skills")), ["github"]);
  assert.deepEqual(fs.readdirSync(path.join(daemon.home, "tmp")), []);
  assert.ok(readFakeSkillsCalls(logFile).length >= 5);

  // A ref or selector that would read as an option is refused before the CLI runs.
  const callsBefore = readFakeSkillsCalls(logFile).length;
  await expectError(
    await postJson(`${daemon.url}/api/skills`, daemon.token, { source: { kind: "skills.sh", ref: "--global" } }),
    400,
    "invalid_request",
  );
  await expectError(
    await postJson(`${daemon.url}/api/skills`, daemon.token, {
      source: { kind: "skills.sh", ref: "owner/repo", skill: "-x" },
    }),
    400,
    "invalid_request",
  );
  assert.equal(readFakeSkillsCalls(logFile).length, callsBefore, "the CLI was never started for a refused value");

  // With no usable CLI (an explicit override that does not exist) the install is a 503.
  const noCli = await daemonWithFakeCli(t, { withCli: false, extraEnv: { PAT_A_MAT_SKILLS_CLI: "/nonexistent/skills" } });
  const unavailable = await postJson(`${noCli.daemon.url}/api/skills`, noCli.daemon.token, {
    source: { kind: "skills.sh", ref: "owner/repo" },
  });
  const unavailableBody = await expectError(unavailable, 503, "skills_cli_unavailable");
  assert.match(unavailableBody.message, /npm install -g skills/);
  assert.deepEqual(await librarySkillNames(noCli.daemon), ["github"]);
});
