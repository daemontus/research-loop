/**
 * Seam 2: the four Sandbox sources of ticket 07, tested directly against the
 * store (no daemon, no Container, no network).
 *
 * - `empty` — an empty base Layer;
 * - `clone` — a `git clone` of a local repository (and of one branch), which
 *   keeps its `.git`, copies objects instead of hard-linking them, runs no
 *   hook of the cloned repository and never waits for a password;
 * - `host-path` — a copy of a host directory inside an Import root, with file
 *   modes and inside symlinks preserved, and every escape refused: a path
 *   outside the roots, a `..` component, a symlink that resolves outside (in
 *   the requested path or inside the copied tree), and a sibling directory
 *   whose name merely starts with the root's name;
 * - `archive` — safe extraction of a tar archive, with every unsafe entry
 *   refused (absolute path, `..`, escaping symlink or hard link, device, fifo,
 *   whiteout name, duplicate, write-through-symlink) and the documented caps
 *   enforced.
 *
 * Every refusal is asserted to leave nothing behind on disk.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { manifestOf } from "../src/sandbox/format.ts";
import { ARCHIVE_LIMITS, extractTarFile, writeTarFile } from "../src/sandbox/tar.ts";
import { createSandbox, layerTreePath } from "../src/sandbox/store.ts";
import { SandboxError, type SandboxSource } from "../src/sandbox/types.ts";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function tempRoot(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Write a file (and its parents) under `base`. */
function put(base: string, relative: string, content: string, mode?: number): void {
  const target = path.join(base, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  if (mode !== undefined) fs.chmodSync(target, mode);
}

/** The base Layer's tree of a freshly created Sandbox. */
function baseTree(root: string): string {
  return layerTreePath(root, "L0001");
}

function read(base: string, relative: string): string {
  return fs.readFileSync(path.join(base, ...relative.split("/")), "utf8");
}

function exists(base: string, relative: string): boolean {
  return fs.existsSync(path.join(base, ...relative.split("/")));
}

function modeOf(file: string): number {
  return fs.lstatSync(file).mode & 0o7777;
}

/** Assert that a create fails with `code` and leaves no Sandbox behind. */
function assertRefused(root: string, source: SandboxSource, code: string, importRoots?: string[]): void {
  assert.throws(
    () => createSandbox({ root, source, ...(importRoots === undefined ? {} : { importRoots }) }),
    (error: unknown) => {
      assert.ok(error instanceof SandboxError, `expected a SandboxError, got ${String(error)}`);
      assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
      return true;
    },
    `expected ${JSON.stringify(source)} to be refused with ${code}`,
  );
  assert.equal(fs.existsSync(root), false, "a refused create leaves no Sandbox store behind");
}

/** Run git with a clean, non-interactive environment. */
function git(cwd: string, args: string[]): string {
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
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function gitAvailable(): boolean {
  const result = spawnSync("git", ["--version"], { encoding: "utf8" });
  return result.error === undefined && result.status === 0;
}

/** A local repository with a default branch, a `feature` branch and a hook. */
function makeRepo(dir: string, hookMarker: string): string {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "--quiet"]);
  git(repo, ["config", "user.email", "tester@example.invalid"]);
  git(repo, ["config", "user.name", "Tester"]);
  put(repo, "README.md", "hello from the repository\n");
  put(repo, "bin/tool.sh", "#!/bin/sh\necho tool\n", 0o755);
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", "first commit"]);
  const defaultBranch = git(repo, ["branch", "--show-current"]).trim();
  git(repo, ["checkout", "--quiet", "-b", "feature"]);
  put(repo, "feature.txt", "only on the feature branch\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", "feature commit"]);
  git(repo, ["checkout", "--quiet", defaultBranch]);
  // A post-checkout hook: `git clone` runs it, and a clone source must not.
  const hook = path.join(repo, ".git", "hooks", "post-checkout");
  fs.writeFileSync(hook, `#!/bin/sh\necho ran > ${JSON.stringify(hookMarker)}\n`);
  fs.chmodSync(hook, 0o755);
  return repo;
}

// ---------------------------------------------------------------------------
// a tar builder, so a test can craft archives no tar writer would emit
// ---------------------------------------------------------------------------

interface TarSpec {
  name: string;
  type?: "file" | "dir" | "symlink" | "hardlink" | "char" | "fifo" | "contiguous";
  mode?: number;
  data?: string | Buffer;
  linkname?: string;
  /** Declare this size in the header while writing `data` only (a truncated archive). */
  declaredSize?: number;
  /** Write a PAX extended header with this path (long names). */
  paxPath?: string;
}

function tarHeader(spec: TarSpec, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  const typeflag =
    spec.type === "dir"
      ? "5"
      : spec.type === "symlink"
        ? "2"
        : spec.type === "hardlink"
          ? "1"
          : spec.type === "char"
            ? "3"
            : spec.type === "fifo"
              ? "6"
              : spec.type === "contiguous"
                ? "7"
                : "0";
  const name = Buffer.from(spec.name, "utf8");
  name.copy(header, 0, 0, Math.min(name.length, 100));
  header.write((spec.mode ?? (spec.type === "dir" ? 0o755 : 0o644)).toString(8).padStart(7, "0"), 100, 7, "ascii");
  header.write("0000000", 108, 7, "ascii");
  header.write("0000000", 116, 7, "ascii");
  header.write(size.toString(8).padStart(11, "0"), 124, 11, "ascii");
  header.write("00000000000", 136, 11, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  const link = Buffer.from(spec.linkname ?? "", "utf8");
  link.copy(header, 157, 0, Math.min(link.length, 100));
  header.write("ustar", 257, 5, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header.write("\0", 154, 1, "ascii");
  header.write(" ", 155, 1, "ascii");
  return header;
}

function buildTar(specs: TarSpec[]): Buffer {
  const chunks: Buffer[] = [];
  for (const spec of specs) {
    const data = spec.data === undefined ? Buffer.alloc(0) : Buffer.from(spec.data);
    const size = spec.declaredSize ?? (spec.type === "file" || spec.type === undefined ? data.length : 0);
    if (spec.paxPath !== undefined) {
      const body = ` path=${spec.paxPath}\n`;
      let length = body.length + 2;
      while (String(length).length + body.length !== length) length = String(length).length + body.length;
      const record = Buffer.from(`${length}${body}`, "utf8");
      chunks.push(tarHeader({ name: "PaxHeaders/entry", type: "file", mode: 0o644 }, record.length));
      chunks.push(record, Buffer.alloc((512 - (record.length % 512)) % 512, 0));
    }
    chunks.push(tarHeader(spec, size));
    if (size > 0) {
      chunks.push(data.subarray(0, Math.min(data.length, size)));
      const pad = (512 - (size % 512)) % 512;
      if (pad > 0 && data.length >= size) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// empty
// ---------------------------------------------------------------------------

test("the empty source makes one empty base Layer, as before", (t) => {
  const dir = tempRoot(t, "pat-a-mat-src-");
  const root = path.join(dir, "sandbox");
  const store = createSandbox({ root, source: { kind: "empty" } });
  assert.equal(store.stack().length, 1);
  const tree = baseTree(root);
  assert.equal(fs.existsSync(tree), true);
  assert.deepEqual(fs.readdirSync(tree), []);
  assert.equal(manifestOf(tree).entries, 0);
  assert.equal(store.getLayer("L0001")?.label, "base");
  assert.equal(store.verifyLayer("L0001").ok, true);
});

// ---------------------------------------------------------------------------
// clone
// ---------------------------------------------------------------------------

test("a clone source checks out a local repository and a chosen branch, keeping .git", (t) => {
  if (!gitAvailable()) {
    t.skip("git is unavailable on this host");
    return;
  }
  const dir = tempRoot(t, "pat-a-mat-src-");
  const marker = path.join(dir, "hook-ran");
  const repo = makeRepo(dir, marker);
  const defaultBranch = git(repo, ["branch", "--show-current"]).trim();

  // The default branch.
  const root = path.join(dir, "sandbox-default");
  createSandbox({ root, source: { kind: "clone", url: repo } });
  const tree = baseTree(root);
  assert.equal(read(tree, "README.md"), "hello from the repository\n");
  assert.equal(exists(tree, "feature.txt"), false, "the feature branch is not checked out");
  assert.equal(exists(tree, ".git/HEAD"), true, "the clone keeps its .git, so the Sandbox is a real repository");
  assert.equal(git(tree, ["branch", "--show-current"]).trim(), defaultBranch);
  assert.equal(modeOf(path.join(tree, "bin", "tool.sh")) & 0o111, 0o111, "an executable file stays executable");
  assert.equal(git(tree, ["status", "--porcelain"]).trim(), "", "the clone is clean");
  assert.equal(fs.existsSync(marker), false, "no hook of the cloned repository ran");

  // A branch, and a `file://` URL.
  const branchRoot = path.join(dir, "sandbox-feature");
  createSandbox({ root: branchRoot, source: { kind: "clone", url: `file://${repo}`, branch: "feature" } });
  const branchTree = baseTree(branchRoot);
  assert.equal(read(branchTree, "feature.txt"), "only on the feature branch\n");
  assert.equal(git(branchTree, ["branch", "--show-current"]).trim(), "feature");
  assert.equal(git(branchTree, ["log", "-1", "--format=%s"]).trim(), "feature commit");

  // A bare repository clones too (that is what a server would hold).
  const bare = path.join(dir, "bare.git");
  git(dir, ["clone", "--quiet", "--bare", repo, bare]);
  const bareRoot = path.join(dir, "sandbox-bare");
  createSandbox({ root: bareRoot, source: { kind: "clone", url: bare } });
  const bareTree = baseTree(bareRoot);
  assert.equal(read(bareTree, "README.md"), "hello from the repository\n");
  assert.equal(git(bareTree, ["branch", "--show-current"]).trim(), defaultBranch);
  assert.equal(git(bareTree, ["status", "--porcelain"]).trim(), "");

  // The Layer shares no inode with the repository it was cloned from: a
  // change inside the Sandbox can never reach the source repository.
  const inodes = (base: string): Set<string> => {
    const out = new Set<string>();
    const walk = (current: string): void => {
      for (const name of fs.readdirSync(current)) {
        const abs = path.join(current, name);
        const st = fs.lstatSync(abs);
        if (st.isDirectory()) walk(abs);
        else out.add(`${String(st.ino)}`);
      }
    };
    walk(path.join(base, ".git"));
    return out;
  };
  const shared = [...inodes(tree)].filter((inode) => inodes(repo).has(inode));
  assert.deepEqual(shared, [], "the clone copies objects instead of hard-linking them");
  assert.equal(fs.existsSync(path.join(tree, ".git", "objects", "pack")), true, "the clone has its own object store");
});

test("a clone source refuses a bad URL, a bad branch and a remote helper, and leaves nothing behind", (t) => {
  if (!gitAvailable()) {
    t.skip("git is unavailable on this host");
    return;
  }
  const dir = tempRoot(t, "pat-a-mat-src-");
  const repo = makeRepo(dir, path.join(dir, "hook-ran"));
  const root = path.join(dir, "sandbox");

  assertRefused(root, { kind: "clone", url: "" }, "invalid_source");
  assertRefused(root, { kind: "clone", url: "   " }, "invalid_source");
  assertRefused(root, { kind: "clone", url: path.join(dir, "missing-repo") }, "invalid_source");
  assertRefused(root, { kind: "clone", url: repo, branch: "no-such-branch" }, "invalid_source");
  assertRefused(root, { kind: "clone", url: repo, branch: "--upload-pack=evil" }, "invalid_source");
  assertRefused(root, { kind: "clone", url: repo, branch: "a..b" }, "invalid_source");
  assertRefused(root, { kind: "clone", url: "ext::sh -c touch /tmp/pat-a-mat-pwned" }, "invalid_source");
  assertRefused(root, { kind: "clone", url: "--upload-pack=touch" }, "invalid_source");
  assertRefused(root, { kind: "clone", url: "https://example.invalid/a b.git" }, "invalid_source");

  // Nothing was created anywhere.
  assert.equal(fs.existsSync(root), false);
  assert.equal(fs.existsSync("/tmp/pat-a-mat-pwned"), false, "a remote-helper URL never ran a command");
  assert.equal(fs.existsSync(path.join(dir, "hook-ran")), false);
});

// ---------------------------------------------------------------------------
// host-path
// ---------------------------------------------------------------------------

test("a host-path source copies a directory inside an Import root, with modes and inside symlinks", (t) => {
  const dir = tempRoot(t, "pat-a-mat-src-");
  const roots = path.join(dir, "roots");
  const source = path.join(roots, "a");
  put(source, "hello.txt", "hello from the host\n");
  put(source, "bin/run.sh", "#!/bin/sh\necho run\n", 0o755);
  put(source, "deep/nested/dir/file.txt", "nested\n");
  put(source, "private.txt", "secret mode\n", 0o600);
  fs.symlinkSync("hello.txt", path.join(source, "link.txt"));
  fs.symlinkSync("deep/nested", path.join(source, "nested-link"));
  fs.mkdirSync(path.join(source, "empty-dir"));

  const root = path.join(dir, "sandbox");
  createSandbox({ root, source: { kind: "host-path", path: source }, importRoots: [roots] });
  const tree = baseTree(root);

  assert.equal(read(tree, "hello.txt"), "hello from the host\n");
  assert.equal(read(tree, "deep/nested/dir/file.txt"), "nested\n");
  assert.equal(modeOf(path.join(tree, "bin", "run.sh")) & 0o111, 0o111, "the exec bit is preserved");
  assert.equal(modeOf(path.join(tree, "private.txt")), 0o600, "file modes are preserved");
  assert.equal(fs.readlinkSync(path.join(tree, "link.txt")), "hello.txt");
  assert.equal(fs.readlinkSync(path.join(tree, "nested-link")), "deep/nested");
  assert.equal(fs.lstatSync(path.join(tree, "link.txt")).isSymbolicLink(), true);
  assert.equal(fs.statSync(path.join(tree, "empty-dir")).isDirectory(), true);

  // The copy is independent of the host directory.
  put(source, "hello.txt", "changed on the host\n");
  put(source, "later.txt", "later\n");
  assert.equal(read(tree, "hello.txt"), "hello from the host\n");
  assert.equal(exists(tree, "later.txt"), false);

  // A symlinked Import root is accepted by its configured spelling too.
  const linkRoot = path.join(dir, "root-link");
  fs.symlinkSync(roots, linkRoot);
  const second = path.join(dir, "sandbox-second");
  createSandbox({
    root: second,
    source: { kind: "host-path", path: path.join(linkRoot, "a") },
    importRoots: [linkRoot],
  });
  assert.equal(read(baseTree(second), "hello.txt"), "changed on the host\n");
});

test("a host path outside the Import roots is refused, including via .. and symlinks", (t) => {
  const dir = tempRoot(t, "pat-a-mat-src-");
  const roots = path.join(dir, "roots");
  const inside = path.join(roots, "a");
  const sibling = path.join(roots, "ab");
  const outside = path.join(dir, "outside");
  put(inside, "in.txt", "in\n");
  put(sibling, "sibling.txt", "sibling\n");
  put(outside, "out.txt", "out\n");
  put(outside, "sub/file.txt", "outside sub\n");
  // A symlink inside the root that points outside it, and one inside the copied tree.
  fs.symlinkSync(outside, path.join(inside, "escape"));
  fs.symlinkSync(path.join(outside, "out.txt"), path.join(inside, "absolute-escape"));
  fs.symlinkSync("../../outside/out.txt", path.join(inside, "relative-escape"));
  put(inside, "sub/ok.txt", "ok\n");

  const root = path.join(dir, "sandbox");
  const rootsArg = [roots];

  // Outside every Import root.
  assertRefused(root, { kind: "host-path", path: outside }, "import_root_denied", rootsArg);
  assertRefused(root, { kind: "host-path", path: dir }, "import_root_denied", rootsArg);
  // No Import roots configured at all.
  assertRefused(root, { kind: "host-path", path: inside }, "import_root_denied", []);
  // A sibling whose name merely starts with the root's name: components, not prefixes.
  assertRefused(root, { kind: "host-path", path: sibling }, "import_root_denied", [inside]);
  assertRefused(root, { kind: "host-path", path: path.join(sibling, "sibling.txt") }, "import_root_denied", [inside]);
  // `..` in the requested path, whether or not it would land back inside a root.
  assertRefused(root, { kind: "host-path", path: `${inside}/../outside` }, "import_root_denied", rootsArg);
  assertRefused(root, { kind: "host-path", path: `${inside}/../a` }, "import_root_denied", rootsArg);
  assertRefused(root, { kind: "host-path", path: `${inside}/../../outside/out.txt` }, "import_root_denied", rootsArg);
  // A symlink in the requested path that resolves outside the root.
  assertRefused(root, { kind: "host-path", path: path.join(inside, "escape") }, "import_root_denied", rootsArg);
  assertRefused(root, { kind: "host-path", path: path.join(inside, "escape", "sub") }, "import_root_denied", rootsArg);
  // A symlink inside the copied tree that points outside it.
  assertRefused(root, { kind: "host-path", path: inside }, "import_root_denied", rootsArg);
  // Not absolute, missing, or not a directory.
  assertRefused(root, { kind: "host-path", path: "a" }, "invalid_source", rootsArg);
  assertRefused(root, { kind: "host-path", path: path.join(inside, "missing") }, "invalid_source", rootsArg);
  assertRefused(root, { kind: "host-path", path: path.join(inside, "in.txt") }, "invalid_source", rootsArg);
  assertRefused(root, { kind: "host-path", path: "" }, "invalid_source", rootsArg);

  // With the two escaping symlinks gone the same directory imports cleanly.
  fs.unlinkSync(path.join(inside, "absolute-escape"));
  fs.unlinkSync(path.join(inside, "relative-escape"));
  // `escape` still points outside: a symlink to a directory outside is refused too.
  assertRefused(root, { kind: "host-path", path: inside }, "import_root_denied", rootsArg);
  fs.unlinkSync(path.join(inside, "escape"));
  createSandbox({ root, source: { kind: "host-path", path: inside }, importRoots: rootsArg });
  assert.equal(read(baseTree(root), "in.txt"), "in\n");
  assert.equal(read(baseTree(root), "sub/ok.txt"), "ok\n");
});

test("a host-path import refuses entries that are not files, directories or symlinks", (t) => {
  const dir = tempRoot(t, "pat-a-mat-src-");
  const roots = path.join(dir, "roots");
  const source = path.join(roots, "a");
  put(source, "ok.txt", "ok\n");
  const fifo = spawnSync("mkfifo", [path.join(source, "pipe")], { encoding: "utf8" });
  if (fifo.error !== undefined || fifo.status !== 0) {
    t.skip("mkfifo is unavailable on this host");
    return;
  }
  assertRefused(path.join(dir, "sandbox"), { kind: "host-path", path: source }, "unsupported_entry", [roots]);
});

// ---------------------------------------------------------------------------
// archive
// ---------------------------------------------------------------------------

/** A directory tree to archive: nested directories, an executable and a symlink. */
function makeTree(base: string): void {
  put(base, "notes.txt", "hello from the archive\n");
  put(base, "bin/run.sh", "#!/bin/sh\necho run\n", 0o755);
  put(base, "docs/deep/nested/plan.md", "line one\nline two\n");
  put(base, "docs/long-" + "n".repeat(120) + ".txt", "a long name\n");
  fs.symlinkSync("../notes.txt", path.join(base, "docs", "link.txt"));
  fs.mkdirSync(path.join(base, "empty"), { recursive: true });
}

test("an archive source extracts a tar (and a gzip tar) with modes, directories and symlinks", (t) => {
  const dir = tempRoot(t, "pat-a-mat-src-");
  const content = path.join(dir, "content");
  fs.mkdirSync(content, { recursive: true });
  makeTree(content);
  const tarFile = path.join(dir, "export.tar");
  const written = writeTarFile(content, tarFile);
  assert.ok(written.bytes > 1024);

  const root = path.join(dir, "sandbox");
  createSandbox({ root, source: { kind: "archive", file: tarFile } });
  const tree = baseTree(root);
  assert.equal(read(tree, "notes.txt"), "hello from the archive\n");
  assert.equal(read(tree, "docs/deep/nested/plan.md"), "line one\nline two\n");
  assert.equal(read(tree, `docs/long-${"n".repeat(120)}.txt`), "a long name\n");
  assert.equal(modeOf(path.join(tree, "bin", "run.sh")) & 0o111, 0o111, "the exec bit survives the round trip");
  assert.equal(fs.readlinkSync(path.join(tree, "docs", "link.txt")), "../notes.txt");
  assert.equal(fs.statSync(path.join(tree, "empty")).isDirectory(), true);
  assert.deepEqual(
    manifestOf(tree),
    manifestOf(content),
    "the extracted Layer is byte-for-byte the tree the archive was made from",
  );

  // The same archive, gzipped, extracts to the same Layer.
  const gzFile = path.join(dir, "export.tar.gz");
  fs.writeFileSync(gzFile, zlib.gzipSync(fs.readFileSync(tarFile)));
  const gzRoot = path.join(dir, "sandbox-gz");
  createSandbox({ root: gzRoot, source: { kind: "archive", file: gzFile } });
  assert.deepEqual(manifestOf(baseTree(gzRoot)), manifestOf(content));
});

test("a real tar archive (plain, gzip and posix) extracts to the same Layer", (t) => {
  if (spawnSync("tar", ["--version"]).status !== 0) {
    t.skip("tar is unavailable on this host");
    return;
  }
  const dir = tempRoot(t, "pat-a-mat-src-");
  const content = path.join(dir, "content");
  fs.mkdirSync(content, { recursive: true });
  makeTree(content);
  const expected = manifestOf(content);
  const run = (args: string[]): void => {
    const result = spawnSync("tar", args, { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, `tar ${args.join(" ")}: ${result.stderr}`);
  };
  run(["-C", "content", "-cf", "gnu.tar", "."]);
  run(["-C", "content", "-czf", "gnu.tar.gz", "."]);
  run(["--format=posix", "-C", "content", "-cf", "pax.tar", "."]);
  for (const name of ["gnu.tar", "gnu.tar.gz", "pax.tar"]) {
    const root = path.join(dir, `sandbox-${name.replace(/\./gu, "-")}`);
    createSandbox({ root, source: { kind: "archive", file: path.join(dir, name) } });
    assert.deepEqual(manifestOf(baseTree(root)), expected, `${name} extracts to the same Layer`);
  }
});

test("an archive with ./-prefixed names and hard links extracts, keeping the link", (t) => {
  const dir = tempRoot(t, "pat-a-mat-src-");
  const archive = path.join(dir, "hand.tar");
  fs.writeFileSync(
    archive,
    buildTar([
      { name: "./", type: "dir" },
      { name: "./a", type: "dir" },
      { name: "./a/one.txt", type: "file", data: "one\n" },
      { name: "./a/two.txt", type: "file", data: "two\n" },
      { name: "./a/hard.txt", type: "hardlink", linkname: "./a/one.txt" },
    ]),
  );
  const root = path.join(dir, "sandbox");
  createSandbox({ root, source: { kind: "archive", file: archive } });
  const tree = baseTree(root);
  assert.equal(read(tree, "a/one.txt"), "one\n");
  assert.equal(read(tree, "a/two.txt"), "two\n");
  assert.equal(read(tree, "a/hard.txt"), "one\n");
  assert.equal(
    fs.lstatSync(path.join(tree, "a", "hard.txt")).ino,
    fs.lstatSync(path.join(tree, "a", "one.txt")).ino,
    "a hard link inside the Layer is kept as a hard link",
  );
});

test("an unsafe archive entry is refused and leaves nothing on disk", (t) => {
  const dir = tempRoot(t, "pat-a-mat-src-");
  const root = path.join(dir, "sandbox");
  let counter = 0;

  const refuse = (specs: TarSpec[], code: string, gzip = false): void => {
    counter += 1;
    const file = path.join(dir, `bad-${counter}.tar${gzip ? ".gz" : ""}`);
    const buffer = buildTar(specs);
    fs.writeFileSync(file, gzip ? zlib.gzipSync(buffer) : buffer);
    assertRefused(root, { kind: "archive", file }, code);
    // Nothing of the archive was extracted anywhere near the store.
    assert.equal(fs.existsSync(path.join(dir, "sandbox")), false);
  };

  // An absolute entry path.
  refuse([{ name: "/etc/pat-a-mat-escape", type: "file", data: "x\n" }], "invalid_source");
  // A `..` component, leading and in the middle.
  refuse([{ name: "../escape.txt", type: "file", data: "x\n" }], "invalid_source");
  refuse([{ name: "a/../../escape.txt", type: "file", data: "x\n" }], "invalid_source");
  refuse([{ name: "a/../b.txt", type: "file", data: "x\n" }], "invalid_source");
  // A symlink whose target leaves the Layer: relative, absolute, and in a PAX name.
  refuse([{ name: "link", type: "symlink", linkname: "../escape.txt" }], "invalid_source");
  refuse([{ name: "link", type: "symlink", linkname: "/etc/passwd" }], "invalid_source");
  refuse([{ name: "a/b/link", type: "symlink", linkname: "../../../escape.txt" }], "invalid_source");
  refuse([{ name: "link", type: "symlink", linkname: "../escape.txt" }], "invalid_source", true);
  // A hard link whose target leaves the Layer or is not there.
  refuse([{ name: "a/hard", type: "hardlink", linkname: "../escape.txt" }], "invalid_source");
  refuse([{ name: "hard", type: "hardlink", linkname: "/etc/passwd" }], "invalid_source");
  refuse([{ name: "hard", type: "hardlink", linkname: "not-there.txt" }], "invalid_source");
  // Writing through a symlink an earlier entry made.
  refuse(
    [
      { name: "a", type: "dir" },
      { name: "a/link", type: "symlink", linkname: "sub" },
      { name: "a/sub", type: "dir" },
      { name: "a/link/through.txt", type: "file", data: "x\n" },
    ],
    "invalid_source",
  );
  // A device and a fifo.
  refuse([{ name: "dev", type: "char", mode: 0o600 }], "unsupported_entry");
  refuse([{ name: "pipe", type: "fifo", mode: 0o600 }], "unsupported_entry");
  refuse([{ name: "contig", type: "contiguous", data: "x\n" }], "unsupported_entry");
  // A whiteout name: overlayfs would read it as a deletion, not a file.
  refuse([{ name: ".wh.passwd", type: "file", data: "" }], "invalid_source");
  refuse([{ name: "dir/.wh..wh..opq", type: "file", data: "" }], "invalid_source");
  // The same entry twice, and a directory that is a file.
  refuse(
    [
      { name: "twice.txt", type: "file", data: "one\n" },
      { name: "twice.txt", type: "file", data: "two\n" },
    ],
    "invalid_source",
  );
  refuse(
    [
      { name: "d", type: "file", data: "x\n" },
      { name: "d", type: "dir" },
    ],
    "invalid_source",
  );
  // A corrupt header (a flipped byte in the checksummed region).
  const corrupt = buildTar([{ name: "ok.txt", type: "file", data: "ok\n" }]);
  corrupt[10] = 0x41;
  const corruptFile = path.join(dir, "corrupt.tar");
  fs.writeFileSync(corruptFile, corrupt);
  assertRefused(root, { kind: "archive", file: corruptFile }, "invalid_source");
  // A truncated archive, and something that is not a tar at all.
  const truncated = path.join(dir, "truncated.tar");
  fs.writeFileSync(truncated, buildTar([{ name: "big.txt", type: "file", data: "short", declaredSize: 4096 }]));
  assertRefused(root, { kind: "archive", file: truncated }, "invalid_source");
  const notTar = path.join(dir, "not.tar");
  fs.writeFileSync(notTar, "this is not a tar archive at all\n");
  assertRefused(root, { kind: "archive", file: notTar }, "invalid_source");
  // A missing archive, a directory instead of an archive, an empty name.
  assertRefused(root, { kind: "archive", file: path.join(dir, "missing.tar") }, "invalid_source");
  assertRefused(root, { kind: "archive", file: dir }, "invalid_source");
  assertRefused(root, { kind: "archive", file: "" }, "invalid_source");
});

test("an archive over the documented entry, size or content cap is refused", (t) => {
  const dir = tempRoot(t, "pat-a-mat-src-");
  const root = path.join(dir, "sandbox");

  // More entries than the documented cap. Every entry names the same
  // directory, so building the archive is cheap and nothing is created.
  const many: TarSpec[] = [];
  for (let index = 0; index <= ARCHIVE_LIMITS.maxEntries; index += 1) many.push({ name: "d", type: "dir" });
  const manyFile = path.join(dir, "many.tar");
  fs.writeFileSync(manyFile, buildTar(many));
  assertRefused(root, { kind: "archive", file: manyFile }, "archive_too_large");

  // More declared content than the documented cap, in one entry: the header is
  // honest about the size, so the cap is hit before anything is read.
  const big = path.join(dir, "big.tar");
  fs.writeFileSync(
    big,
    buildTar([{ name: "big.bin", type: "file", data: "x", declaredSize: ARCHIVE_LIMITS.maxContentBytes + 1 }]),
  );
  assertRefused(root, { kind: "archive", file: big }, "archive_too_large");

  // An archive file over the documented byte cap (sparse, so it costs nothing).
  const huge = path.join(dir, "huge.tar");
  fs.writeFileSync(huge, "x");
  fs.truncateSync(huge, ARCHIVE_LIMITS.maxBytes + 1);
  assertRefused(root, { kind: "archive", file: huge }, "archive_too_large");

  // A gzip bomb: the decompressed stream itself is capped (the content cap
  // plus room for headers), so a small compressed file cannot expand without
  // limit. The cap is overridden here so the test does not build 256 MiB.
  const bomb = path.join(dir, "bomb.tar.gz");
  fs.writeFileSync(bomb, zlib.gzipSync(Buffer.alloc(17 * 1024 * 1024, 0)));
  assert.ok(fs.statSync(bomb).size < 64 * 1024, "the compressed bomb is tiny");
  assert.throws(
    () => extractTarFile(bomb, path.join(dir, "bomb-out"), { limits: { maxContentBytes: 0 } }),
    (error: unknown) => error instanceof SandboxError && error.code === "archive_too_large",
  );
  // And an ordinary archive whose declared content is over an overridden cap.
  const overCap = path.join(dir, "over-cap.tar");
  fs.writeFileSync(overCap, buildTar([{ name: "big.txt", type: "file", data: "x".repeat(4096) }]));
  assert.throws(
    () => extractTarFile(overCap, path.join(dir, "over-cap-out"), { limits: { maxContentBytes: 1024 } }),
    (error: unknown) => error instanceof SandboxError && error.code === "archive_too_large",
  );
});
