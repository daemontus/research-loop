/**
 * The `.gitignore` matcher (ticket 21), checked against real `git check-ignore`
 * output.
 *
 * Integration excludes a file matched by a `.gitignore` of a repository in the
 * Sandbox from Conflict checks and drops it: two Subagents that both build a
 * `target/` directory must never collide over it. The matcher in
 * `src/sandbox/gitignore.ts` is pure — it reads `.gitignore` files out of Layer
 * trees and runs no `git` binary on Sandbox content — so these tests hold it
 * against the answer `git check-ignore` gives for the same tree: the fixture
 * repositories here are the test's own, made in a temp directory.
 *
 * `git` is only a reference in this file. When it is not on the PATH the
 * comparison tests skip with that reason (nothing is silently weaker: the
 * behavioural tests below them still run).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { ignoreRulesOfDirectory, ignoreRulesOfLayers, isIgnoredByRules, parseGitignore } from "../src/sandbox/gitignore.ts";
import { copyLayerPaths, readStackPath, type LowerLayer } from "../src/sandbox/format.ts";
import { layerTreePath } from "../src/sandbox/store.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(root: string, relative: string, content = ""): void {
  const target = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function mkdirp(root: string, relative: string): void {
  fs.mkdirSync(path.join(root, ...relative.split("/")), { recursive: true });
}

/** Real `git check-ignore`: the reference answer for one path of one repository. */
function gitSaysIgnored(repo: string, relative: string): boolean {
  const result = spawnSync("git", ["check-ignore", "--quiet", "--", relative], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });
  if (result.error !== undefined) throw new Error(`git is not usable: ${result.error.message}`);
  // 0 = ignored, 1 = not ignored, 128 = a fatal error (a broken fixture).
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git check-ignore ${relative} failed: ${result.stderr}`);
  }
  return result.status === 0;
}

function gitAvailable(): boolean {
  const result = spawnSync("git", ["--version"], { encoding: "utf8" });
  return result.error === undefined && result.status === 0;
}

/** Every `.gitignore` pattern the comparison covers, in one repository. */
function fixtureRepo(root: string): void {
  spawnSync("git", ["init", "--quiet", "."], { cwd: root, encoding: "utf8" });
  put(
    root,
    ".gitignore",
    [
      "# a comment",
      "",
      "*.log",
      "target/",
      "/root-only",
      "sub/*.tmp",
      "!keep.log",
      "a\\ b.txt",
      "**/anywhere.txt",
      "docs/**",
      "!docs/keep.md",
      "cache",
      "build/*.o",
      "!build/keep.o",
      "inbox/",
      "!inbox/re-included.txt",
      "?",
      "[0-9].txt",
      "q?.dat",
      "deep/**/leaf.txt",
      "trail\\ ",
    ].join("\n"),
  );
  mkdirp(root, "target");
  put(root, "target/out.bin", "binary\n");
  mkdirp(root, "sub/deep/target");
  put(root, "sub/deep/target/x.o", "x\n");
  put(root, "root-only", "x\n");
  mkdirp(root, "sub/root-only");
  put(root, "a.log", "x\n");
  put(root, "keep.log", "x\n");
  put(root, "sub/x.tmp", "x\n");
  put(root, "sub/other.txt", "x\n");
  put(root, "anywhere.txt", "x\n");
  put(root, "sub/deep/anywhere.txt", "x\n");
  mkdirp(root, "docs/a");
  put(root, "docs/a/page.md", "x\n");
  put(root, "docs/keep.md", "x\n");
  mkdirp(root, "cache");
  put(root, "cache/c.bin", "x\n");
  mkdirp(root, "build");
  put(root, "build/x.o", "x\n");
  put(root, "build/keep.o", "x\n");
  put(root, "build/x.txt", "x\n");
  mkdirp(root, "inbox");
  put(root, "inbox/msg.txt", "x\n");
  put(root, "inbox/re-included.txt", "x\n");
  put(root, "a-b.txt", "x\n");
  put(root, "1.txt", "x\n");
  put(root, "x.txt", "x\n");
  put(root, "q1.dat", "x\n");
  put(root, "q11.dat", "x\n");
  mkdirp(root, "deep/one/two");
  put(root, "deep/leaf.txt", "x\n");
  put(root, "deep/one/two/leaf.txt", "x\n");
  put(root, "trail ", "x\n");
  put(root, "ordinary.txt", "x\n");
  // A directory whose own `.gitignore` overrides the file above it.
  mkdirp(root, "sub/nested");
  put(root, "sub/nested/.gitignore", "*.txt\n!plain.txt\n");
  put(root, "sub/nested/notes.txt", "x\n");
  put(root, "sub/nested/plain.txt", "x\n");
  put(root, "sub/notes.txt", "x\n");
}

const COMPARED_PATHS: readonly string[] = [
  "a.log",
  "keep.log",
  "target",
  "target/out.bin",
  "sub/deep/target",
  "sub/deep/target/x.o",
  "root-only",
  "sub/root-only",
  "sub/x.tmp",
  "sub/other.txt",
  "anywhere.txt",
  "sub/deep/anywhere.txt",
  "docs",
  "docs/a",
  "docs/a/page.md",
  "docs/keep.md",
  "cache",
  "cache/c.bin",
  "build/x.o",
  "build/keep.o",
  "build/x.txt",
  "inbox",
  "inbox/msg.txt",
  "inbox/re-included.txt",
  "a-b.txt",
  "1.txt",
  "x.txt",
  "q1.dat",
  "q11.dat",
  "deep/leaf.txt",
  "deep/one/two/leaf.txt",
  "trail ",
  "ordinary.txt",
  "sub/nested/notes.txt",
  "sub/nested/plain.txt",
  "sub/notes.txt",
];

test("the matcher answers every documented pattern exactly as git check-ignore does", (t) => {
  if (!gitAvailable()) {
    t.skip("git is not on the PATH, so there is no reference answer to compare with");
    return;
  }
  const root = tempDir(t, "pat-a-mat-gitignore-");
  fixtureRepo(root);
  const matcher = ignoreRulesOfDirectory(root);
  const disagreements: string[] = [];
  for (const relative of COMPARED_PATHS) {
    const absolute = path.join(root, ...relative.split("/"));
    const isDir = fs.existsSync(absolute) && fs.statSync(absolute).isDirectory();
    const ours = matcher.isIgnored(relative, isDir);
    const git = gitSaysIgnored(root, relative);
    if (ours !== git) disagreements.push(`${relative} (dir: ${isDir}): matcher ${ours}, git ${git}`);
  }
  assert.deepEqual(disagreements, [], "the matcher agrees with git check-ignore on every path");
  // The comparison is only worth something if both answers occur.
  const ignored = COMPARED_PATHS.filter((relative) => {
    const absolute = path.join(root, ...relative.split("/"));
    return matcher.isIgnored(relative, fs.statSync(absolute).isDirectory());
  });
  assert.ok(ignored.length >= 12, `the fixture ignores a good part of its paths (${ignored.length})`);
  assert.ok(
    COMPARED_PATHS.some((relative) => {
      const absolute = path.join(root, ...relative.split("/"));
      return !matcher.isIgnored(relative, fs.statSync(absolute).isDirectory());
    }),
    "and leaves others alone",
  );
});

test("nested repositories each answer for their own paths, as git check-ignore run at that repository does", (t) => {
  if (!gitAvailable()) {
    t.skip("git is not on the PATH, so there is no reference answer to compare with");
    return;
  }
  const root = tempDir(t, "pat-a-mat-gitignore-nested-");
  spawnSync("git", ["init", "--quiet", "."], { cwd: root, encoding: "utf8" });
  put(root, ".gitignore", "*.log\nbuild/\n");
  const inner = path.join(root, "repo");
  mkdirp(root, "repo");
  spawnSync("git", ["init", "--quiet", "."], { cwd: inner, encoding: "utf8" });
  put(root, "repo/.gitignore", "*.tmp\n!keep.tmp\n");
  mkdirp(root, "repo/build");
  put(root, "repo/a.log", "x\n");
  put(root, "repo/a.tmp", "x\n");
  put(root, "repo/keep.tmp", "x\n");
  put(root, "outside.log", "x\n");
  put(root, "plain.txt", "x\n");
  mkdirp(root, "other");
  put(root, "other/b.log", "x\n");

  const matcher = ignoreRulesOfDirectory(root);
  assert.deepEqual([...matcher.repos].sort(), ["", "repo"], "both repositories were found");

  // Where the outer repository answers, the nested repository's own rules come
  // after the outer ones (a deeper `.gitignore` wins), exactly as git does.
  for (const relative of ["repo/a.log", "repo/a.tmp", "repo/keep.tmp", "outside.log", "plain.txt", "other/b.log"]) {
    const absolute = path.join(root, ...relative.split("/"));
    assert.equal(
      matcher.isIgnored(relative, fs.statSync(absolute).isDirectory()),
      gitSaysIgnored(root, relative),
      `${relative} as git answers it at the outer repository`,
    );
  }
  // The inner repository's own answer is the same where only its rules apply.
  for (const relative of ["a.tmp", "keep.tmp"]) {
    assert.equal(
      matcher.isIgnored(`repo/${relative}`, false),
      gitSaysIgnored(inner, relative),
      `repo/${relative} as git answers it at the nested repository`,
    );
  }
  // A path outside every repository is never ignored, whatever a `.gitignore`
  // above it says.
  const loose = tempDir(t, "pat-a-mat-gitignore-loose-");
  put(loose, ".gitignore", "*.log\n");
  put(loose, "x.log", "x\n");
  assert.equal(ignoreRulesOfDirectory(loose).isIgnored("x.log", false), false, "no repository, no rules");
  assert.deepEqual(ignoreRulesOfDirectory(loose).repos, []);
});

test("a .gitignore above a repository does not apply inside it, and a path inside .git never matches", (t) => {
  const root = tempDir(t, "pat-a-mat-gitignore-above-");
  put(root, ".gitignore", "*.log\n");
  mkdirp(root, "repo");
  fs.writeFileSync(path.join(root, "repo", ".git"), "gitdir: /nowhere\n");
  put(root, "repo/x.log", "x\n");
  const matcher = ignoreRulesOfDirectory(root);
  assert.deepEqual(matcher.repos, ["repo"], "the repository is the directory holding .git");
  assert.equal(matcher.isIgnored("repo/x.log", false), false, "the Sandbox root's rules are above the repository");
  assert.equal(matcher.isIgnored(".git/config", false), false);
  assert.equal(matcher.isIgnored("repo/.git/index", false), false);
  assert.equal(matcher.isIgnored("", false), false);
});

test("parseGitignore reads git's syntax: comments, escapes, negation, anchoring, classes and **", () => {
  const rules = parseGitignore(
    ["# c", "!not-a-comment-after-hash", "\\#literal", "\\!literal-bang", "  ", "*.log", "/anchored", "dir/",
     "a/**/b", "**/lead", "trail\\ ", "[!0-9]x", "?", "  spaced  "].join("\n"),
    "sub",
  );
  const sources = rules.map((rule) => rule.source);
  assert.deepEqual(sources, [
    "!not-a-comment-after-hash",
    "\\#literal",
    "\\!literal-bang",
    "*.log",
    "/anchored",
    "dir/",
    "a/**/b",
    "**/lead",
    "trail\\ ",
    "[!0-9]x",
    "?",
    "  spaced",
  ]);
  const bySource = new Map(rules.map((rule) => [rule.source, rule]));
  assert.equal(bySource.get("!not-a-comment-after-hash")?.negated, true, "a leading ! negates");
  assert.equal(bySource.get("\\!literal-bang")?.negated, false, "an escaped ! is a literal character");
  assert.equal(bySource.get("dir/")?.dirOnly, true, "a trailing / is directory-only");
  assert.equal(bySource.get("/anchored")?.pattern.test("anchored"), true, "a leading / anchors to the .gitignore's dir");
  assert.equal(bySource.get("/anchored")?.pattern.test("sub/anchored"), false);
  assert.equal(bySource.get("*.log")?.pattern.test("sub/x.log"), true, "an unanchored pattern matches at any depth");
  assert.equal(bySource.get("*.log")?.pattern.test("x.log"), true);
  assert.equal(bySource.get("a/**/b")?.pattern.test("a/b"), true, "/**/ matches zero directories");
  assert.equal(bySource.get("a/**/b")?.pattern.test("a/x/y/b"), true);
  assert.equal(bySource.get("**/lead")?.pattern.test("lead"), true, "a leading **/ matches in every directory");
  assert.equal(bySource.get("**/lead")?.pattern.test("x/y/lead"), true);
  assert.equal(bySource.get("[!0-9]x")?.pattern.test("ax"), true);
  assert.equal(bySource.get("[!0-9]x")?.pattern.test("5x"), false);
  assert.equal(bySource.get("?")?.pattern.test("a"), true);
  assert.equal(bySource.get("?")?.pattern.test("ab"), false);
  assert.equal(bySource.get("trail\\ ")?.pattern.test("trail "), true, "an escaped trailing space is part of the pattern");
  // git matches a leading space as part of the name (checked by hand against
  // `git check-ignore -v`: `.gitignore:1:  spaced\t  spaced`), so `spaced` alone is not a match.
  assert.equal(bySource.get("  spaced")?.pattern.test("  spaced"), true, "a leading space is part of the pattern");
  assert.equal(bySource.get("  spaced")?.pattern.test("spaced"), false);
  assert.equal(rules.every((rule) => rule.base === "sub"), true, "each rule remembers its .gitignore's directory");
});

test("isIgnoredByRules cannot re-include a file under an ignored directory, and needs a repository", () => {
  const rules = parseGitignore("dir/\n!dir/file.txt\n", "");
  assert.equal(isIgnoredByRules("dir", true, rules, [""]), true);
  assert.equal(isIgnoredByRules("dir/file.txt", false, rules, [""]), true, "git cannot re-include under an excluded dir");
  assert.equal(isIgnoredByRules("dir/file.txt", false, rules, []), false, "not in a repository: never ignored");
});

test("a Layer stack resolves .gitignore rules through the Layers: an upper .gitignore replaces a lower one", (t) => {
  const root = tempDir(t, "pat-a-mat-gitignore-layers-");
  const lowerTree = layerTreePath(root, "L0000");
  const upperTree = layerTreePath(root, "L0001");
  put(lowerTree, "repo/.git", "gitdir: /nowhere\n");
  put(lowerTree, "repo/.gitignore", "*.log\n");
  put(upperTree, "repo/.gitignore", "*.tmp\n");
  put(upperTree, "repo/sub/.gitignore", "*.log\n!keep.log\n");
  const lowers: LowerLayer[] = [
    { id: "L0001", tree: upperTree, opaqueDirs: new Set() },
    { id: "L0000", tree: lowerTree, opaqueDirs: new Set() },
  ];
  const matcher = ignoreRulesOfLayers(lowers);
  assert.deepEqual(matcher.repos, ["repo"], "the repository is found in the Layer that holds its .git");
  assert.equal(matcher.isIgnored("repo/x.tmp", false), true, "the upper .gitignore adds its rule");
  assert.equal(matcher.isIgnored("repo/x.log", false), false, "the upper .gitignore replaced the lower one");
  assert.equal(matcher.isIgnored("repo/sub/x.log", false), true, "a nested .gitignore adds its rules");
  assert.equal(matcher.isIgnored("repo/sub/keep.log", false), false, "and its negations come after them");
  // The stack's own metadata decides what the rules are: a whiteout of the
  // `.gitignore` removes its rules, and a `.git` hidden by it removes the repo.
  const deleted: LowerLayer[] = [
    { id: "L0002", tree: layerTreePath(root, "L0002"), opaqueDirs: new Set() },
    ...lowers,
  ];
  fs.mkdirSync(layerTreePath(root, "L0002"), { recursive: true });
  const checkpointDelete = spawnSync("mknod", [path.join(layerTreePath(root, "L0002"), "repo"), "c", "0", "0"]);
  if (checkpointDelete.status === 0) {
    // A whiteout node for `repo` itself: the repository is gone from the stack.
    const hidden = ignoreRulesOfLayers(deleted);
    assert.equal(hidden.isIgnored("repo/x.tmp", false), false);
  }
  assert.equal(readStackPath(lowers, "repo/.git").kind, "file");
});

test("copyLayerPaths copies only the named paths, keeping modes, symlinks, whiteouts and opaque markers", (t) => {
  const root = tempDir(t, "pat-a-mat-copy-paths-");
  const src = path.join(root, "src");
  const dst = path.join(root, "dst");
  put(src, "keep/a.txt", "a\n");
  fs.chmodSync(path.join(src, "keep", "a.txt"), 0o755);
  put(src, "drop/b.txt", "b\n");
  fs.symlinkSync("a.txt", path.join(src, "keep", "link"));
  const copied = copyLayerPaths(src, dst, ["keep/a.txt", "keep", "keep/link"], "L0009");
  assert.equal(copied.entries, 3);
  assert.deepEqual(copied.opaqueDirs, []);
  assert.equal(fs.readFileSync(path.join(dst, "keep", "a.txt"), "utf8"), "a\n");
  assert.equal(fs.statSync(path.join(dst, "keep", "a.txt")).mode & 0o777, 0o755);
  assert.equal(fs.readlinkSync(path.join(dst, "keep", "link")), "a.txt");
  assert.equal(fs.existsSync(path.join(dst, "drop")), false, "nothing outside the named paths is copied");
});
