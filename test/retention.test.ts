/**
 * Retention (ticket 14) at its own seams, with no Podman and no daemon: an
 * in-process `Factory` over a seeded data directory.
 *
 * The seeded Sessions are finished, so nothing runs; every case is about the
 * files and rows a finished Session leaves behind:
 *
 * - **archive**: Layers, caches, scratch and the `/skills` view go; transcripts,
 *   Plans, the Session record and its usage records stay; the Session is marked
 *   archived and its record becomes read-only;
 * - **delete**: the transcripts and Plans go too, and a Tombstone keeps the
 *   title, project placeholder, dates, usage and cost, outcome and PR-link
 *   placeholder — while the usage totals do not move;
 * - **purge**: everything goes, usage records included, so the totals drop;
 * - the **git hazard scan**: every hazard type in a Sandbox with two
 *   repositories, nothing for a clean repository, no crash for a repository
 *   with no commits, a hostile repository's hooks and fsmonitor never run, and
 *   nothing in the Sandbox changes;
 * - the **storage report**: free space, per-Session and per-Layer numbers that
 *   match the store's own `usage()` and the directories on disk.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";

import { FactoryStore } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { measureDir } from "../src/sandbox/format.ts";
import { GIT_SCAN_CONFIG, openSandbox } from "../src/sandbox/store.ts";
import { Factory, sessionTitleOf } from "../src/sessions/manager.ts";
import { SESSION_STORAGE_CATEGORIES } from "../src/storage/service.ts";
import {
  fingerprintTree,
  gitIn,
  makeCleanRepo,
  makeHazardRepo,
  makeHostileRepo,
  makeRepoWithNoCommits,
} from "./helpers/gitfixtures.ts";
import { listTree, retentionMechanismsOk, seedRetentionSession } from "./helpers/retention.ts";

/** A temp directory for one test, removed when the test ends. */
function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A PATH with everything the host has except `git`: one symlink per entry of
 * every PATH directory, `git` left out.
 */
function pathWithoutGit(t: { after: (fn: () => void) => void }, dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    if (entry === "") continue;
    let names: string[] = [];
    try {
      names = fs.readdirSync(entry);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name === "git") continue;
      const link = path.join(dir, name);
      if (fs.existsSync(link)) continue;
      try {
        fs.symlinkSync(path.join(entry, name), link);
      } catch {
        // a name that cannot be linked is simply not on this PATH
      }
    }
  }
  return dir;
}

/** An in-process Factory over a data directory, with the store the test reads rows from. */
function factoryOf(
  t: { after: (fn: () => Promise<void> | void) => void },
  home: string,
): { factory: Factory; store: FactoryStore } {
  const store = new FactoryStore(path.join(home, "factory.db"));
  const factory = new Factory({ home, store, log: () => {} });
  t.after(async () => {
    await factory.close();
    store.close();
  });
  return { factory, store };
}

function codeOf(error: unknown): string {
  return error instanceof FactoryError ? `${error.status} ${error.code}` : String(error);
}

/** The git fixture: a clean repository, one with every hazard, one with no commits. */
function gitFixture(dir: string): { fixture: string } {
  const fixture = path.join(dir, "fixture");
  const remotes = path.join(dir, "remotes");
  makeCleanRepo(path.join(fixture, "clean"), path.join(remotes, "clean.git"));
  makeHazardRepo(path.join(fixture, "hazard"), path.join(remotes, "hazard.git"));
  makeRepoWithNoCommits(path.join(fixture, "fresh"));
  return { fixture };
}

test("a Session's title is the first non-blank line of its prompt, squashed and capped", () => {
  assert.equal(sessionTitleOf("  Fix   the build\nsecond line"), "Fix the build");
  assert.equal(sessionTitleOf("\n\n  \nAfter blank lines\nmore"), "After blank lines");
  assert.equal(sessionTitleOf(""), "(no prompt)");
  const long = sessionTitleOf("x".repeat(200));
  assert.equal(long.length, 120);
  assert.ok(long.endsWith("…"));
});

test("the hazard scan reports every hazard type in a Sandbox with two repositories, and nothing for a clean one", (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-hazards-");
  const remotes = path.join(dir, "remotes");
  // Two repositories in one Sandbox: `repo-a` and the nested `sub/repo-b`.
  const fixture = path.join(dir, "fixture");
  const a = makeHazardRepo(path.join(fixture, "repo-a"), path.join(remotes, "a.git"));
  const b = makeHazardRepo(path.join(fixture, "sub", "repo-b"), path.join(remotes, "b.git"));
  const home = tempDir(t, "pat-a-mat-hazards-home-");
  const seeded = seedRetentionSession(home, { fixture, checkpoint: true });
  const { factory } = factoryOf(t, home);

  const layerTree = path.join(seeded.paths.sandbox, "layers", seeded.layers[0] as string, "tree");
  const before = fingerprintTree(layerTree);

  const report = factory.sessionHazards(seeded.id);
  assert.equal(report.hasHazards, true);
  assert.deepEqual(
    report.repos.map((repo) => repo.path),
    ["repo-a", "sub/repo-b"],
    "both repositories are found, sorted, by their path inside the Sandbox",
  );
  const pairs: Array<[typeof report.repos[number] | undefined, { localCommit: string; branch: string }]> = [
    [report.repos[0], a],
    [report.repos[1], b],
  ];
  for (const [repo, expected] of pairs) {
    assert.ok(repo !== undefined);
    assert.equal(repo.hasHazards, true);
    assert.deepEqual(repo.uncommitted, [" M README.md"], "an uncommitted change");
    assert.deepEqual(repo.unpushedCommits, [expected.localCommit], "a commit no remote has");
    assert.deepEqual(repo.localOnlyBranches, [expected.branch], "a local-only branch");
    assert.equal(repo.stashes.length, 1, "a stash");
    assert.match(repo.stashes[0] as string, /stash@\{0\}/);
  }

  // The scan changed nothing: the Layer's tree is exactly what it was (paths,
  // modes, sizes, mtimes, contents), the store's manifests still verify, and a
  // second scan gives the same answer.
  const again = factory.sessionHazards(seeded.id);
  assert.deepEqual(again, report);
  assert.equal(fingerprintTree(layerTree), before, "the Sandbox's Layer is untouched by the scan");
  const store = openSandbox({ root: seeded.paths.sandbox }, { garbageCollect: false });
  try {
    for (const verification of store.verifyLayers()) assert.equal(verification.ok, true, verification.id);
  } finally {
    store.close();
  }

  // A Sandbox of clean, pushed repositories has no hazards.
  const cleanHome = tempDir(t, "pat-a-mat-hazards-clean-");
  const cleanFixture = path.join(dir, "clean-fixture");
  makeCleanRepo(path.join(cleanFixture, "one"), path.join(remotes, "one.git"));
  const cleanSeeded = seedRetentionSession(cleanHome, { fixture: cleanFixture });
  // A repository with no commits at all is scanned without a crash: its one
  // untracked file is a hazard, it has no commits to be unpushed, and its only
  // branch is local-only.
  const freshFixture = path.join(dir, "fresh-fixture");
  makeRepoWithNoCommits(path.join(freshFixture, "fresh"));
  const freshSeeded = seedRetentionSession(cleanHome, { fixture: freshFixture });
  // A Session that never got a Sandbox reports nothing rather than failing.
  const bare = seedRetentionSession(cleanHome, { transcriptEntries: 1 });
  const clean = factoryOf(t, cleanHome).factory;

  const cleanReport = clean.sessionHazards(cleanSeeded.id);
  assert.deepEqual(cleanReport.repos.map((repo) => repo.path), ["one"]);
  assert.equal(cleanReport.hasHazards, false, "a committed, pushed, stash-free repository has no hazards");
  const freshReport = clean.sessionHazards(freshSeeded.id);
  assert.equal(freshReport.hasHazards, true);
  assert.deepEqual(freshReport.repos[0]?.uncommitted, ["?? untracked.txt"], "a repository with no commits still reports");
  assert.deepEqual(freshReport.repos[0]?.unpushedCommits, [], "it has no commits to push");
  assert.deepEqual(
    freshReport.repos[0]?.localOnlyBranches,
    [],
    "an unborn branch is no ref at all, so there is no local-only branch to report",
  );
  assert.deepEqual(freshReport.repos[0]?.stashes, []);
  assert.deepEqual(clean.sessionHazards(bare.id), { repos: [], hasHazards: false });
  assert.throws(() => clean.sessionHazards("ses_nope"), (error: unknown) => codeOf(error) === "404 not_found");
});

test("a hostile repository's hooks, fsmonitor, gpg program and filter drivers never run during a scan, and nothing in the Sandbox changes", (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-hostile-");
  const marker = path.join(dir, "marker.txt");
  const fixture = path.join(dir, "fixture");
  makeHostileRepo(path.join(fixture, "hostile"), path.join(dir, "remotes", "hostile.git"), marker);

  // The repository really is hostile: a plain `git status` in a copy of it runs
  // the repository's own fsmonitor program and creates the marker.
  fs.rmSync(marker, { force: true });
  const plain = path.join(dir, "plain");
  fs.cpSync(path.join(fixture, "hostile"), plain, { recursive: true });
  const unhardened = spawnSync("git", ["status", "--porcelain"], { cwd: plain, encoding: "utf8" });
  assert.equal(unhardened.status, 0, "the control `git status` succeeded");
  assert.equal(fs.existsSync(marker), true, "and it ran the repository's fsmonitor script");
  fs.rmSync(marker, { force: true });

  // The hardened scan runs none of them: no marker, and the Sandbox is byte for
  // byte what it was.
  const home = tempDir(t, "pat-a-mat-hostile-home-");
  const seeded = seedRetentionSession(home, { fixture });
  const { factory } = factoryOf(t, home);
  const layerTree = path.join(seeded.paths.sandbox, "layers", seeded.layers[0] as string, "tree");
  const before = fingerprintTree(layerTree);

  const report = factory.sessionHazards(seeded.id);
  assert.equal(fs.existsSync(marker), false, "the hardened scan ran no program from the repository");
  assert.deepEqual(report.repos.map((repo) => repo.path), ["hostile"]);
  // The repository's own config hides untracked files from `git status`; the
  // scan overrides that, so its report is honest.
  assert.deepEqual(report.repos[0]?.uncommitted, ["?? untracked.txt"]);
  assert.equal(fingerprintTree(layerTree), before, "the scan wrote nothing into the Sandbox");
});

test("a repository's own filter drivers do not run during a scan, though a hardened status without the filter overrides runs them", (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-filter-");
  const marker = path.join(dir, "marker.txt");
  const fixture = path.join(dir, "fixture");
  makeHostileRepo(path.join(fixture, "hostile"), path.join(dir, "remotes", "hostile.git"), marker);

  // A copy of the repository, scanned the way the Factory scans — except that
  // the filter overrides are left out. `git status` converts the work tree
  // through the repository's own `filter.evil`/`filter.evilproc` drivers
  // (named in `.git/config`, selected by the committed `.gitattributes`), so
  // the script runs and the marker appears. Nothing else in the hardening
  // stops it.
  const copy = path.join(dir, "copy");
  fs.cpSync(path.join(fixture, "hostile"), copy, { recursive: true });
  fs.rmSync(marker, { force: true });
  const withoutFilterOverrides = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "--no-pager",
      `--work-tree=${copy}`,
      ...GIT_SCAN_CONFIG.flatMap((entry) => ["-c", entry]),
      "status",
      "--porcelain",
      "--ignore-submodules=all",
    ],
    {
      cwd: copy,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_ATTR_NOSYSTEM: "1",
        LC_ALL: "C",
      },
    },
  );
  assert.equal(withoutFilterOverrides.status, 0, `the hardened status without filter overrides ran: ${String(withoutFilterOverrides.stderr)}`);
  assert.equal(fs.existsSync(marker), true, "the repository's filter driver ran, so the override is what stops it");
  fs.rmSync(marker, { force: true });

  // The real scan: no filter driver runs, and the Sandbox is unchanged.
  const home = tempDir(t, "pat-a-mat-filter-home-");
  const seeded = seedRetentionSession(home, { fixture });
  const { factory } = factoryOf(t, home);
  const layerTree = path.join(seeded.paths.sandbox, "layers", seeded.layers[0] as string, "tree");
  const before = fingerprintTree(layerTree);
  const report = factory.sessionHazards(seeded.id);
  assert.equal(fs.existsSync(marker), false, "the scan ran no filter driver of the repository");
  assert.deepEqual(report.repos.map((repo) => repo.path), ["hostile"]);
  assert.deepEqual(report.repos[0]?.uncommitted, ["?? untracked.txt"]);
  assert.equal(fingerprintTree(layerTree), before, "the scan wrote nothing into the Sandbox");
});

test("a repository's core.worktree cannot point the scan at a host directory outside the Sandbox", (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-worktree-");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret-host-file.txt"), "not for the Dashboard\n");
  const fixture = path.join(dir, "fixture");
  const repo = path.join(fixture, "repo");
  makeCleanRepo(repo, path.join(dir, "remotes", "repo.git"));
  // The repository's config points its work tree at a directory on the host,
  // outside the Sandbox, holding a file the Factory must never read out.
  gitIn(repo, ["config", "core.worktree", outside]);
  fs.writeFileSync(path.join(repo, "untracked.txt"), "inside the Sandbox\n");

  // The control: a plain `git status` in a copy of the repository honours
  // `core.worktree` and reads the host directory.
  const copy = path.join(dir, "copy");
  fs.cpSync(repo, copy, { recursive: true });
  const unhardened = spawnSync("git", ["status", "--porcelain"], { cwd: copy, encoding: "utf8" });
  assert.equal(unhardened.status, 0);
  assert.match(unhardened.stdout, /secret-host-file\.txt/, "core.worktree really does reach the host directory");

  const outsideBefore = fingerprintTree(outside);
  const home = tempDir(t, "pat-a-mat-worktree-home-");
  const seeded = seedRetentionSession(home, { fixture });
  const { factory } = factoryOf(t, home);
  const report = factory.sessionHazards(seeded.id);
  assert.deepEqual(report.repos.map((entry) => entry.path), ["repo"], "the repository in the Sandbox is scanned");
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("secret-host-file"), false, "nothing from the host directory is in the report");
  assert.deepEqual(
    report.repos[0]?.uncommitted,
    ["?? untracked.txt"],
    "the scan reads the repository's own work tree inside the Sandbox",
  );
  assert.equal(fingerprintTree(outside), outsideBefore, "the host directory outside the Sandbox is untouched");
});

test("a missing git binary is a 503 git_unavailable rather than a crash or a false clean report", (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-nogit-");
  const { fixture } = gitFixture(dir);
  const home = tempDir(t, "pat-a-mat-nogit-home-");
  const seeded = seedRetentionSession(home, { fixture });
  const { factory } = factoryOf(t, home);
  assert.equal(factory.sessionHazards(seeded.id).hasHazards, true, "with git on the PATH the scan reports the hazards");

  // Hide git from the host PATH for this one scan: the scan runs host `git`,
  // and its absence must be said out loud, never smoothed into "no hazards".
  // The rest of the PATH stays (the Sandbox store still needs fuse-overlayfs
  // to mount the view it scans in).
  const path_ = process.env.PATH;
  process.env.PATH = pathWithoutGit(t, path.join(dir, "bin-without-git"));
  try {
    assert.throws(
      () => factory.sessionHazards(seeded.id),
      (error: unknown) => {
        assert.equal(codeOf(error), "503 git_unavailable");
        assert.match((error as Error).message, /git/);
        return true;
      },
    );
  } finally {
    process.env.PATH = path_;
  }
  assert.equal(factory.sessionHazards(seeded.id).hasHazards, true, "and it works again once git is back");
});

test("archive removes Layers, caches, scratch and the /skills view, keeps transcripts and Plans, and is idempotent", async (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-archive-");
  const { fixture } = gitFixture(dir);
  const home = tempDir(t, "pat-a-mat-archive-home-");
  const seeded = seedRetentionSession(home, { fixture, checkpoint: true, prompt: "Archive me\nwith a second line" });
  const { factory, store } = factoryOf(t, home);
  assert.ok(seeded.layers.length >= 2, "the seeded Sandbox has its base Layer and an integrated Checkpoint");

  const before = factory.getSession(seeded.id);
  const totalsBefore = factory.usageReport().totals;
  const sessionUsageBefore = store.usageTotalsForSession(seeded.id);
  assert.ok(sessionUsageBefore.requests > 0, "the seeded Session made requests");
  assert.ok(measureDir(seeded.paths.sandbox).bytes > 0);

  const archived = await factory.archiveSession(seeded.id);
  assert.equal(archived.archived, true);
  assert.notEqual(archived.archivedAt, null, "the archive records when it happened");
  assert.equal(archived.status, "completed", "the status is what it was");
  assert.equal(archived.id, seeded.id);
  assert.deepEqual(archived.usage, before.usage, "its usage totals are untouched");

  // What remains: the transcripts, the Plan and the Session's metadata record.
  const remaining = listTree(seeded.paths.sessionDir);
  remaining.sort();
  assert.deepEqual(remaining, [
    "agents",
    "agents/reviewer",
    "agents/reviewer/transcript.jsonl",
    "agents/worker",
    "agents/worker/transcript.jsonl",
    "plans",
    "plans/plan-1.json",
    "sandbox",
    "sandbox/store.json",
  ]);
  assert.equal(fs.existsSync(seeded.paths.plan), true, "the Plan is kept");
  for (const gone of [
    path.join(seeded.paths.sandbox, "layers"),
    path.join(seeded.paths.sandbox, "overlays"),
    path.join(seeded.paths.sandbox, "views"),
    path.join(seeded.paths.sandbox, "notes"),
    path.join(seeded.paths.sandbox, "exports"),
    path.join(seeded.paths.sandbox, "tmp"),
    seeded.paths.caches,
    seeded.paths.skills,
  ]) {
    assert.equal(fs.existsSync(gone), false, `${gone} is gone`);
  }
  for (const slot of ["worker", "reviewer"]) {
    assert.equal(fs.existsSync(seeded.paths.scratch[slot] as string), false, "the Agent's scratch is gone");
  }

  // The store remembers that it was archived and reports nothing on disk.
  const state = JSON.parse(fs.readFileSync(path.join(seeded.paths.sandbox, "store.json"), "utf8")) as {
    archived?: { archivedAt?: string; layersRemoved?: string[] };
    stack?: string[];
  };
  assert.equal(typeof state.archived?.archivedAt, "string");
  assert.ok((state.archived?.layersRemoved ?? []).length >= 2);
  assert.deepEqual(state.stack, []);
  const storeHandle = openSandbox({ root: seeded.paths.sandbox }, { garbageCollect: false });
  try {
    assert.deepEqual(storeHandle.usage().layers, []);
    assert.equal(storeHandle.usage().totalBytes, 0, "the archived store holds no bytes");
  } finally {
    storeHandle.close();
  }

  // The Session is still readable, its transcript too, and its usage records
  // are exactly where they were.
  assert.equal(factory.getSession(seeded.id).archived, true);
  assert.equal(factory.transcript(seeded.id, "worker", { limit: "50" }).total, 3, "the transcript is still readable");
  assert.deepEqual(factory.usageReport().totals, totalsBefore, "archiving moves no usage total");
  assert.deepEqual(store.usageTotalsForSession(seeded.id), sessionUsageBefore);

  // Idempotent: the same call again changes nothing and keeps the archive time.
  const again = await factory.archiveSession(seeded.id);
  assert.equal(again.archivedAt, archived.archivedAt);

  // An archived Session is read-only: every control action is a 409.
  for (const [what, action] of [
    ["pause", async () => await factory.pause(seeded.id)],
    ["resume", async () => await factory.resume(seeded.id)],
    ["abort", async () => await factory.abort(seeded.id)],
    ["Final approval", async () => await factory.giveFinalApproval(seeded.id)],
    ["a human message", async () => factory.sendHumanMessage(seeded.id, "worker", "hello")],
    ["an export", async () => factory.exportSession(seeded.id)],
  ] as Array<[string, () => Promise<unknown>]>) {
    await assert.rejects(action, (error: unknown) => {
      assert.equal(codeOf(error), "409 invalid_state", `${what} on an archived Session`);
      assert.match((error as Error).message, /archived/);
      return true;
    });
  }
  // Nothing left to scan for hazards.
  assert.deepEqual(factory.sessionHazards(seeded.id), { repos: [], hasHazards: false });

  // The storage report agrees: no Layers, and the archived flag is set.
  const storage = (await factory.storageReport()).sessions.find((entry) => entry.sessionId === seeded.id);
  assert.ok(storage !== undefined);
  assert.equal(storage.archived, true);
  assert.deepEqual(storage.layers, []);
  assert.equal(storage.categories.find((entry) => entry.name === "layers")?.bytes, 0);
  assert.ok(storage.totalBytes > 0, "the transcripts still take room");
});

test("delete removes the transcripts and Plans and keeps a Tombstone, while usage totals stay", async (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-delete-");
  const { fixture } = gitFixture(dir);
  const home = tempDir(t, "pat-a-mat-delete-home-");
  const seeded = seedRetentionSession(home, { fixture, prompt: "Delete me\nsecond line" });
  // Things that are not the Session's: the Skill library and the owner-only
  // secrets file. No retention action may touch them.
  const librarySkill = path.join(home, "skills", "kept-skill", "SKILL.md");
  fs.mkdirSync(path.dirname(librarySkill), { recursive: true });
  fs.writeFileSync(librarySkill, "---\nname: kept-skill\n---\n\nKept.\n");
  const secretsFile = path.join(home, "secrets.json");
  fs.writeFileSync(secretsFile, JSON.stringify({ version: 1, secrets: { KEPT_SECRET: "a-kept-value-1234" } }), {
    mode: 0o600,
  });
  const { factory, store } = factoryOf(t, home);

  const before = factory.getSession(seeded.id);
  const usageBefore = factory.usageReport();
  assert.deepEqual(
    before.usage,
    {
      requests: 2,
      unpricedRequests: 0,
      tokens: { input: 1200, output: 110, cacheRead: 0, cacheWrite: 0, total: 1310 },
      // 1000 in × $3 + 100 out × $15, then 200 in × $3 + 10 out × $15, in micro-USD.
      costMicros: 1000 * 3 + 100 * 15 + 200 * 3 + 10 * 15,
    },
    "the seeded usage is priced by the rates stored with each request",
  );

  const tombstone = await factory.deleteSession(seeded.id);
  assert.equal(tombstone.sessionId, seeded.id);
  assert.equal(tombstone.title, "Delete me", "the title is the prompt's first line");
  assert.equal(tombstone.project, null, "a Session belongs to no Project until ticket 30");
  assert.deepEqual(tombstone.prLinks, [], "no pull request links until tickets 30 and 31");
  assert.equal(tombstone.workflow, "one-shot");
  assert.equal(tombstone.model, "faux/m1");
  assert.equal(tombstone.createdAt, before.createdAt);
  assert.equal(tombstone.archivedAt, null, "it was not archived first");
  assert.equal(tombstone.finishedAt, before.finishedAt);
  assert.ok(typeof tombstone.finishedAt === "string" && tombstone.finishedAt !== "");
  assert.ok(Date.parse(tombstone.deletedAt) >= Date.parse(before.createdAt));
  assert.deepEqual(tombstone.outcome, { status: "completed", error: null });
  assert.deepEqual(tombstone.usage, before.usage, "the Tombstone carries the Session's usage and cost");

  // Nothing remains on disk: no directory, no transcripts, no Plan, no store.
  assert.equal(fs.existsSync(seeded.paths.sessionDir), false, "the Session's directory is gone");
  assert.equal(fs.existsSync(seeded.paths.transcripts["worker"] as string), false);
  assert.equal(fs.existsSync(seeded.paths.plan), false);
  assert.equal(fs.existsSync(librarySkill), true, "the Skill library is not a Session's to delete");
  assert.equal(fs.existsSync(secretsFile), true, "nor is the secrets file");

  // The Session's record is gone; a Tombstone is listed instead.
  assert.throws(
    () => factory.getSession(seeded.id),
    (error: unknown) => codeOf(error) === "404 not_found",
    "a deleted Session is not a Session any more",
  );
  assert.equal(store.getSession(seeded.id), null);
  assert.deepEqual(store.listAgents(seeded.id), [], "its Agents went with it");
  assert.deepEqual(factory.tombstones().map((entry) => entry.sessionId), [seeded.id]);
  assert.throws(() => factory.sessionHazards(seeded.id), (error: unknown) => codeOf(error) === "404 not_found");
  assert.throws(() => factory.transcript(seeded.id, "worker"), (error: unknown) => codeOf(error) === "404 not_found");

  // **Usage totals survive a delete**, and the Session is still in the history.
  const usageAfter = factory.usageReport();
  assert.deepEqual(usageAfter.totals, usageBefore.totals, "deleting moved no usage total");
  assert.deepEqual(usageAfter.byDay, usageBefore.byDay);
  assert.deepEqual(usageAfter.byProvider, usageBefore.byProvider);
  assert.deepEqual(usageAfter.byAgent, usageBefore.byAgent);
  assert.deepEqual(
    usageAfter.bySession.find((entry) => entry.sessionId === seeded.id),
    usageBefore.bySession.find((entry) => entry.sessionId === seeded.id),
    "the deleted Session is still in the usage history, with its totals",
  );
  assert.equal(store.countUsageForSession(seeded.id), 2, "its usage records are kept");

  // Idempotent: deleting again returns the Tombstone the first call stored.
  assert.deepEqual(await factory.deleteSession(seeded.id), tombstone);

  // **Purge drops what the delete kept**: the Tombstone and the usage records.
  const purged = await factory.purgeSession(seeded.id);
  assert.deepEqual([...purged.removed].sort(), ["tombstone", "usageRecords"]);
  assert.equal(purged.usageRecordsRemoved, 2);
  assert.equal(purged.bytesFreed, 0, "nothing was left on disk to free");
  assert.deepEqual(factory.tombstones(), []);
  assert.equal(store.countUsageForSession(seeded.id), 0);
  const usageAfterPurge = factory.usageReport();
  assert.equal(usageAfterPurge.totals.requests, usageBefore.totals.requests - 2);
  assert.deepEqual(usageAfterPurge.totals.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
  assert.equal(usageAfterPurge.totals.costMicros, 0);
  assert.deepEqual(usageAfterPurge.bySession, [], "the Session leaves the usage history for good");
  assert.deepEqual(usageAfterPurge.byAgent, []);
  assert.deepEqual(usageAfterPurge.byDay, []);
  assert.deepEqual(usageAfterPurge.byProvider, []);
  // Nothing left to purge: the second call has nothing to name.
  await assert.rejects(
    async () => await factory.purgeSession(seeded.id),
    (error: unknown) => codeOf(error) === "404 not_found",
  );
});

test("purge removes everything at once, and reports the bytes it freed", async (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-purge-");
  const { fixture } = gitFixture(dir);
  const home = tempDir(t, "pat-a-mat-purge-home-");
  const seeded = seedRetentionSession(home, { fixture, checkpoint: true });
  const { factory, store } = factoryOf(t, home);
  const bytesBefore = measureDir(seeded.paths.sessionDir).bytes;
  assert.ok(bytesBefore > 0);
  const totalsBefore = factory.usageReport().totals;

  const purged = await factory.purgeSession(seeded.id);
  assert.deepEqual([...purged.removed].sort(), ["files", "session", "usageRecords"]);
  assert.equal(purged.sessionId, seeded.id);
  assert.equal(purged.usageRecordsRemoved, 2);
  assert.equal(purged.bytesFreed, bytesBefore, "the bytes it freed are the Session directory's");
  assert.equal(fs.existsSync(seeded.paths.sessionDir), false, "the whole directory is gone");
  assert.equal(store.getSession(seeded.id), null);
  assert.deepEqual(store.listTombstones(), [], "no Tombstone is left behind");
  assert.equal(store.countUsageForSession(seeded.id), 0);
  assert.equal(factory.usageReport().totals.requests, totalsBefore.requests - 2);
  assert.throws(() => factory.getSession(seeded.id), (error: unknown) => codeOf(error) === "404 not_found");
  await assert.rejects(
    async () => await factory.purgeSession(seeded.id),
    (error: unknown) => codeOf(error) === "404 not_found",
  );
});

test("a Session that is not finished cannot be archived, deleted or purged", async (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-retire-live-");
  const { fixture } = gitFixture(dir);
  const home = tempDir(t, "pat-a-mat-retire-live-home-");
  // Seeded straight into a non-terminal status and never resumed (no recover
  // ran): it stands for a Session that is still going.
  const seeded = seedRetentionSession(home, { fixture, status: "awaiting_final_approval" });
  const { factory } = factoryOf(t, home);
  for (const [what, action] of [
    ["archived", async () => await factory.archiveSession(seeded.id)],
    ["deleted", async () => await factory.deleteSession(seeded.id)],
    ["purged", async () => await factory.purgeSession(seeded.id)],
  ] as Array<[string, () => Promise<unknown>]>) {
    await assert.rejects(action, (error: unknown) => {
      assert.equal(codeOf(error), "409 invalid_state", `a running Session cannot be ${what}`);
      assert.match((error as Error).message, /awaiting_final_approval/);
      return true;
    });
  }
  // Nothing was touched.
  assert.equal(fs.existsSync(seeded.paths.transcripts["worker"] as string), true);
  assert.equal(fs.existsSync(seeded.paths.plan), true);
  assert.equal(factory.getSession(seeded.id).status, "awaiting_final_approval");
});

test("the storage report measures free space, the data directory, each Session and each Layer", async (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = tempDir(t, "pat-a-mat-storage-");
  const { fixture } = gitFixture(dir);
  const home = tempDir(t, "pat-a-mat-storage-home-");
  const seeded = seedRetentionSession(home, { fixture, checkpoint: true });
  const { factory, store } = factoryOf(t, home);

  const report = await factory.storageReport();
  assert.equal(report.filesystem.path, fs.realpathSync(home));
  assert.ok(report.filesystem.totalBytes > 0);
  assert.ok(report.filesystem.freeBytes > 0, "the data filesystem reports its free space");
  assert.ok(report.filesystem.freeBytes <= report.filesystem.totalBytes);
  assert.equal(report.filesystem.usedBytes, report.filesystem.totalBytes - report.filesystem.freeBytes);
  assert.equal(report.guard.active, false, "free space is far above the 10 GiB default on this host");
  assert.equal(report.guard.thresholdBytes, 10 * 1024 ** 3);
  assert.equal(report.guard.activatedAt, null);

  // The Session's numbers: the categories add up to the Session's total, the
  // total is what the directory measures, and each Layer is the store's own.
  const storage = report.sessions.find((entry) => entry.sessionId === seeded.id);
  assert.ok(storage !== undefined);
  assert.equal(storage.archived, false);
  const measured = measureDir(seeded.paths.sessionDir);
  assert.equal(storage.totalBytes, measured.bytes);
  assert.equal(storage.totalDiskBytes, measured.diskBytes);
  assert.deepEqual(
    storage.categories.map((entry) => entry.name),
    [...SESSION_STORAGE_CATEGORIES],
    "every category is reported, in a fixed order",
  );
  assert.equal(
    storage.categories.reduce((total, entry) => total + entry.bytes, 0),
    storage.totalBytes,
    "the categories add up to the Session's total",
  );
  const category = (name: string): number => storage.categories.find((entry) => entry.name === name)?.bytes ?? 0;
  assert.ok(
    category("transcripts") >= fs.statSync(seeded.paths.transcripts.worker as string).size,
    "the transcripts category holds the transcript files",
  );
  assert.ok(category("caches") >= 2048, "the seeded Cache path directory is counted");
  assert.ok(
    category("skills") >= fs.statSync(path.join(seeded.paths.skills, "seeded-skill2", "SKILL.md")).size,
    "the seeded /skills view is counted",
  );
  assert.ok(category("plans") >= fs.statSync(seeded.paths.plan).size, "the seeded Plan is counted");
  assert.ok(category("scratch") >= 2 * "scratch notes of the worker\n".length, "the Agents' scratch is counted");
  assert.ok(
    category("other") >= fs.statSync(path.join(seeded.paths.sandbox, "store.json")).size,
    "store.json is in `other`",
  );
  const layerBytes = storage.layers.reduce((total, layer) => total + layer.bytes, 0);
  assert.ok(layerBytes > 0, "the Layer trees are counted");
  assert.ok(category("layers") >= layerBytes, "and the layers category holds at least the Layer trees");

  const sandbox = openSandbox({ root: seeded.paths.sandbox }, { garbageCollect: false });
  try {
    const usage = sandbox.usage();
    assert.deepEqual(
      storage.layers,
      usage.layers.map((layer) => ({
        id: layer.id,
        kind: layer.kind,
        inStack: layer.inStack,
        bytes: layer.bytes,
        diskBytes: layer.diskBytes,
        entries: layer.entries,
      })),
      "each Layer's row is the Sandbox store's own number",
    );
    assert.equal(storage.layers.length, 2, "the base Layer and the integrated Checkpoint");
    assert.equal(storage.layers.every((layer) => layer.inStack), true);
  } finally {
    sandbox.close();
  }

  // The Factory's totals: the Session's directory plus the rest of the data
  // directory (the database here), and the categories add up again.
  assert.deepEqual(
    report.factory.categories.map((entry) => entry.name),
    ["sessions", "uploads", "skills", "helpers", "environments", "database", "other"],
  );
  const factoryCategory = (name: string): number =>
    report.factory.categories.find((entry) => entry.name === name)?.bytes ?? 0;
  assert.equal(factoryCategory("sessions"), storage.totalBytes, "the only Session is the whole sessions directory");
  assert.ok(factoryCategory("database") > 0, "factory.db is counted");
  assert.equal(
    report.factory.categories.reduce((total, entry) => total + entry.bytes, 0),
    report.factory.totalBytes,
    "the Factory's categories add up to its total",
  );

  // A Session whose directory is missing (never ran, or purged) is all zeros;
  // a leftover directory no Session claims is listed, so the totals add up.
  store.createSession({
    id: "ses_neverseented",
    workflow: "one-shot",
    prompt: "No directory at all.",
    model: "faux/m1",
    autoApproveFinal: true,
    status: "completed",
    paused: false,
    environment: "default",
    image: null,
    secrets: [],
    skills: [],
  });
  const orphanDir = path.join(home, "sessions", "ses_orphaned");
  fs.mkdirSync(path.join(orphanDir, "caches"), { recursive: true });
  fs.writeFileSync(path.join(orphanDir, "caches", "junk.bin"), Buffer.alloc(512, 1));
  const second = await factory.storageReport();
  const missing = second.sessions.find((entry) => entry.sessionId === "ses_neverseented");
  assert.ok(missing !== undefined, "a Session with no directory is still listed");
  assert.equal(missing.totalBytes, 0);
  assert.deepEqual(missing.layers, []);
  const orphan = second.sessions.find((entry) => entry.sessionId === "ses_orphaned");
  assert.ok(orphan !== undefined, "a leftover directory is listed");
  assert.equal(orphan.archived, false);
  assert.ok(orphan.totalBytes >= 512);
  assert.equal(
    second.factory.categories.find((entry) => entry.name === "sessions")?.bytes,
    second.sessions.reduce((total, entry) => total + entry.totalBytes, 0),
    "the sessions category is the sum of every listed Session",
  );
});
