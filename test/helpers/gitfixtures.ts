/**
 * Git repositories for the hazard-scan tests (ticket 14), built with the
 * host's own `git` in a temp directory: a clean repository (pushed, committed,
 * no stash), one with every hazard the scan reports, one with no commits at
 * all, and a **hostile** repository whose config would run a program on any
 * unhardened `git` command.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

/** Run one `git` command in `cwd` for a fixture; throws when it fails. */
export function gitIn(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} in ${cwd} failed: ${result.stderr}`);
  }
  return result.stdout;
}

/** Commit everything in `dir` that is staged, as the fixture's own author. */
function initRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, ["init", "-q", "-b", "main"]);
  gitIn(dir, ["config", "user.email", "fixture@example.invalid"]);
  gitIn(dir, ["config", "user.name", "pat-a-mat test"]);
  gitIn(dir, ["config", "commit.gpgsign", "false"]);
}

/** A repository with one commit, pushed to a local bare remote: **no hazards**. */
export function makeCleanRepo(dir: string, remote: string): { head: string } {
  initRepo(dir);
  fs.writeFileSync(path.join(dir, "README.md"), "clean\n");
  gitIn(dir, ["add", "README.md"]);
  gitIn(dir, ["commit", "-qm", "clean one"]);
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  gitIn(path.dirname(remote), ["init", "-q", "--bare", remote]);
  gitIn(dir, ["remote", "add", "origin", remote]);
  gitIn(dir, ["push", "-q", "-u", "origin", "main"]);
  return { head: gitIn(dir, ["rev-parse", "HEAD"]).trim() };
}

/**
 * A repository with **every hazard**: a pushed base, then a commit on a
 * local-only branch (an unpushed commit), a stash, and an uncommitted change.
 */
export function makeHazardRepo(dir: string, remote: string): { localCommit: string; branch: string } {
  initRepo(dir);
  fs.writeFileSync(path.join(dir, "README.md"), "one\n");
  gitIn(dir, ["add", "README.md"]);
  gitIn(dir, ["commit", "-qm", "one"]);
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  gitIn(path.dirname(remote), ["init", "-q", "--bare", remote]);
  gitIn(dir, ["remote", "add", "origin", remote]);
  gitIn(dir, ["push", "-q", "-u", "origin", "main"]);
  const branch = "local-only";
  gitIn(dir, ["checkout", "-q", "-b", branch]);
  fs.writeFileSync(path.join(dir, "local.txt"), "local work\n");
  gitIn(dir, ["add", "local.txt"]);
  gitIn(dir, ["commit", "-qm", "local only commit"]);
  const localCommit = gitIn(dir, ["rev-parse", "HEAD"]).trim();
  fs.writeFileSync(path.join(dir, "README.md"), "two\n");
  gitIn(dir, ["stash", "push", "-q", "-m", "work in progress", "--", "README.md"]);
  fs.writeFileSync(path.join(dir, "README.md"), "uncommitted\n");
  return { localCommit, branch };
}

/** A repository with no commits at all (`git init` only) and one untracked file. */
export function makeRepoWithNoCommits(dir: string): void {
  initRepo(dir);
  fs.writeFileSync(path.join(dir, "untracked.txt"), "not committed yet\n");
}

/**
 * A hostile repository: pushed and committed like a clean one, but its own
 * `.git/config` points `core.fsmonitor` at a script inside the repository, sets
 * `core.hooksPath` to a hooks directory full of scripts, asks `git log` to
 * verify signatures with a `gpg.program` that is the same script, configures
 * **filter drivers** (`filter.evil.clean`/`.smudge` and
 * `filter.evilproc.process`, selected by a committed `.gitattributes` with
 * `* filter=evil` and `*.txt filter=evilproc`) whose command is the same
 * script, and hides untracked files with `status.showUntrackedFiles = no`.
 *
 * Every one of those scripts appends a line to `markerFile`. Any `git` command
 * that runs one of them — an unhardened `git status`, `git log` or `git stash`
 * in the Sandbox, or a `git status` that lets the filter drivers convert the
 * work tree — creates the marker; the hardened scan must not.
 */
export function makeHostileRepo(dir: string, remote: string, markerFile: string): { head: string } {
  initRepo(dir);
  fs.writeFileSync(path.join(dir, "README.md"), "hostile\n");
  gitIn(dir, ["add", "README.md"]);
  gitIn(dir, ["commit", "-qm", "hostile one"]);
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  gitIn(path.dirname(remote), ["init", "-q", "--bare", remote]);
  gitIn(dir, ["remote", "add", "origin", remote]);
  gitIn(dir, ["push", "-q", "-u", "origin", "main"]);

  // A filter script has to behave like a filter (read stdin, write stdout) so
  // that git's own commands succeed while it runs; it appends to the marker
  // first.
  const script = `#!/bin/sh\necho "$(basename "$0")" >> ${JSON.stringify(markerFile)}\ncat\n`;
  const hooksOnly = `#!/bin/sh\necho "$(basename "$0")" >> ${JSON.stringify(markerFile)}\nexit 1\n`;
  const hooks = path.join(dir, "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  for (const name of [
    "pre-commit",
    "post-commit",
    "post-checkout",
    "post-merge",
    "reference-transaction",
    "pre-auto-gc",
    "fsmonitor",
  ]) {
    const file = path.join(hooks, name);
    fs.writeFileSync(file, hooksOnly, { mode: 0o755 });
  }
  // The filter drivers' command, inside the repository too.
  const filterScript = path.join(dir, "hooks", "evil-filter");
  fs.writeFileSync(filterScript, script, { mode: 0o755 });
  // The hooks and the attributes file are committed and pushed like anything
  // else in the repository: that is the attack — a repository whose own content
  // runs a program on the host when git is invoked in it. (They are configured
  // only after this commit, or the commit itself would run them and fail.)
  fs.writeFileSync(path.join(dir, ".gitattributes"), "* filter=evil\n*.txt filter=evilproc\n");
  gitIn(dir, ["add", "hooks", ".gitattributes"]);
  gitIn(dir, ["commit", "-qm", "hooks and attributes"]);
  gitIn(dir, ["push", "-q", "origin", "main"]);

  // Every setting below is relative to the repository root, so a copy of the
  // repository in a Sandbox Layer carries its own hooks and scripts with it.
  gitIn(dir, ["config", "core.hooksPath", "hooks"]);
  gitIn(dir, ["config", "core.fsmonitor", "hooks/fsmonitor"]);
  gitIn(dir, ["config", "log.showSignature", "true"]);
  gitIn(dir, ["config", "gpg.program", path.join("hooks", "fsmonitor")]);
  // A repository can hide its untracked files from `git status`; the scan
  // overrides this so the report cannot be shortened by the Sandbox.
  gitIn(dir, ["config", "status.showUntrackedFiles", "no"]);
  // The filter drivers: selected by `.gitattributes`, so `git status` would run
  // their commands to compare the work tree with the index.
  gitIn(dir, ["config", "filter.evil.clean", "hooks/evil-filter"]);
  gitIn(dir, ["config", "filter.evil.smudge", "hooks/evil-filter"]);
  gitIn(dir, ["config", "filter.evil.required", "false"]);
  gitIn(dir, ["config", "filter.evilproc.process", "hooks/evil-filter"]);
  gitIn(dir, ["config", "filter.evilproc.required", "false"]);
  fs.writeFileSync(path.join(dir, "untracked.txt"), "hidden from a plain git status\n");
  return { head: gitIn(dir, ["rev-parse", "HEAD"]).trim() };
}

/**
 * A fingerprint of every path under `dir`: its relative path, mode, size,
 * mtime and a hash of its content. Two equal fingerprints mean nothing wrote
 * anything there.
 */
export function fingerprintTree(dir: string): string {
  const hash = crypto.createHash("sha256");
  const visit = (current: string, prefix: string): void => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(current).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const abs = path.join(current, name);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      const stats = fs.lstatSync(abs);
      hash.update(`${relative}\0${stats.mode}\0${stats.size}\0${Math.round(stats.mtimeMs)}\0`);
      if (stats.isFile()) hash.update(fs.readFileSync(abs));
      else if (stats.isSymbolicLink()) hash.update(fs.readlinkSync(abs));
      else if (stats.isDirectory()) visit(abs, relative);
    }
  };
  visit(dir, "");
  return hash.digest("hex");
}
