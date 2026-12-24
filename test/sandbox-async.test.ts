/**
 * The store's operations with their heavy work on worker threads: the same
 * results as in place, one at a time per Sandbox, the event loop free
 * meanwhile, and nothing half-done when the store moves on underneath.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { fuseMechanism, unmountViewsUnder } from "../src/sandbox/fuse.ts";
import { cleanupOrphanViews } from "../src/sandbox/orphans.ts";
import { cloneSource } from "../src/sandbox/sources.ts";
import { createSandbox, createSandboxAsync, openSandbox, type SandboxStore } from "../src/sandbox/store.ts";
import { sourceError } from "../src/sessions/launch-plan.ts";
import { SandboxError } from "../src/sandbox/types.ts";

function tempRoot(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-async-"));
  t.after(() => {
    unmountViewsUnder(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function needViews(t: TestContext): boolean {
  const mechanism = fuseMechanism();
  if (!mechanism.ok) t.skip(mechanism.reason ?? "no Overlay mechanism");
  return mechanism.ok;
}

function put(base: string, relative: string, content: string): void {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function leftovers(store: SandboxStore): string[] {
  const tmp = path.join(store.root, "tmp");
  return fs.existsSync(tmp) ? fs.readdirSync(tmp) : [];
}

function gitRepo(dir: string): string {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  put(repo, "README.md", "hello\n");
  const git = (...args: string[]): void => {
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
    assert.equal(result.status, 0, String(result.stderr));
  };
  git("init", "--quiet", "-b", "main");
  git("add", ".");
  git("commit", "--quiet", "-m", "one");
  return repo;
}

/** Put a `git` that runs `script` first on the PATH for one test. */
function fakeGit(t: TestContext, dir: string, script: string): void {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before ?? ""}`;
  t.after(() => {
    process.env.PATH = before;
  });
}

test("createSandboxAsync makes the same base Layer as createSandbox", async (t) => {
  const dir = tempRoot(t);
  const source = path.join(dir, "in");
  put(source, "a/b.txt", "b\n");
  const importRoots = [dir];
  const spec = { kind: "host-path", path: source } as const;
  const now = createSandbox({ root: path.join(dir, "one"), source: spec, importRoots });
  const later = await createSandboxAsync({ root: path.join(dir, "two"), source: spec, importRoots });
  assert.equal(later.getLayer("L0001")?.manifestHash, now.getLayer("L0001")?.manifestHash);
  assert.equal(later.getLayer("L0001")?.entries, 2);

  const denied = path.join(dir, "three");
  await assert.rejects(
    createSandboxAsync({ root: denied, source: spec, importRoots: [] }),
    (error: unknown) => error instanceof SandboxError && error.code === "import_root_denied",
    "an error keeps its class and code across the thread",
  );
  assert.equal(fs.existsSync(denied), false, "a source that cannot be used leaves nothing behind");
});

test("a clone runs beside the event loop, and a failed one leaves nothing behind", async (t) => {
  const dir = tempRoot(t);
  const repo = gitRepo(dir);
  const store = await createSandboxAsync({ root: path.join(dir, "ok"), source: { kind: "clone", url: repo } });
  assert.equal(fs.readFileSync(path.join(store.root, "layers/L0001/tree/README.md"), "utf8"), "hello\n");

  const root = path.join(dir, "bad");
  await assert.rejects(
    createSandboxAsync({ root, source: { kind: "clone", url: repo, branch: "nope" } }),
    /the clone of .*repo \(branch nope\) failed: .*nope/,
  );
  assert.equal(fs.existsSync(root), false);
});

test("a clone that takes too long, or is stopped, ends with everything it started", async (t) => {
  const dir = tempRoot(t);
  const pids = path.join(dir, "pids");
  // The transport helper of a real clone is a child too, and keeps stderr open.
  fakeGit(t, dir, `sleep 300 & echo $! >> ${pids}; wait`);
  const clone = { kind: "clone", url: "https://example.com/x.git" } as const;

  let ticks = 0;
  const ticker = setInterval(() => (ticks += 1), 20);
  t.after(() => clearInterval(ticker));
  await assert.rejects(
    cloneSource(clone, path.join(dir, "t1", "tree"), { cloneTimeoutMs: 600 }),
    (error: unknown) =>
      error instanceof SandboxError &&
      error.code === "source_unavailable" &&
      /did not finish within 0.6 s and was stopped/.test(error.message),
  );
  clearInterval(ticker);
  assert.ok(ticks >= 10, `the event loop kept running (${ticks} ticks)`);

  const stop = new AbortController();
  const stopped = cloneSource(clone, path.join(dir, "t2", "tree"), { signal: stop.signal });
  setTimeout(() => stop.abort(), 300);
  await assert.rejects(stopped, /did not run: it was stopped/);

  const started = fs.readFileSync(pids, "utf8").trim().split("\n").map(Number);
  assert.equal(started.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 200));
  for (const pid of started) assert.throws(() => process.kill(pid, 0), /ESRCH/, "the clone's child is gone");
});

test("a clone the network failed is told from one that can never work", async (t) => {
  const dir = tempRoot(t);
  const said = path.join(dir, "said");
  fakeGit(t, dir, `cat ${said} >&2; exit 128`);
  const codeFor = async (stderr: string): Promise<string> => {
    fs.writeFileSync(said, `${stderr}\n`);
    try {
      await cloneSource({ kind: "clone", url: "https://example.com/x.git" }, path.join(dir, "tree"));
    } catch (error) {
      assert.ok(error instanceof SandboxError);
      assert.equal(sourceError(error).status, error.code === "source_unavailable" ? 502 : 400);
      return error.code;
    }
    return "cloned";
  };
  for (const stderr of [
    "fatal: unable to access 'https://example.com/x.git/': Could not resolve host: example.com",
    "fatal: unable to access 'https://example.com/x.git/': Failed to connect to example.com port 443 after 21 ms: Couldn't connect to server",
    "fatal: unable to access 'https://example.com/x.git/': The requested URL returned error: 503",
    "fatal: unable to access 'https://example.com/x.git/': The requested URL returned error: 429",
    "error: RPC failed; curl 56 GnuTLS recv error (-9)\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output",
    "fatal: the remote end hung up unexpectedly",
    "ssh: connect to host example.com port 22: Connection timed out\nfatal: Could not read from remote repository.",
  ]) {
    assert.equal(await codeFor(stderr), "source_unavailable", stderr);
  }
  for (const stderr of [
    "remote: Repository not found.\nfatal: repository 'https://example.com/x.git/' not found",
    "fatal: unable to access 'https://example.com/x.git/': The requested URL returned error: 403",
    "fatal: Authentication failed for 'https://example.com/x.git/'",
    "fatal: Remote branch error-503 not found in upstream origin",
    "git@example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
  ]) {
    assert.equal(await codeFor(stderr), "invalid_source", stderr);
  }
});

test("a launch that died while its source was copied is removed at the next start", (t) => {
  const home = tempRoot(t);
  put(home, "sessions/ses_dead/sandbox/layers/L0001/tree/half.txt", "half");
  put(home, "sessions/ses_kept/sandbox/layers/L0001/tree/x.txt", "x");
  put(home, "sessions/ses_kept/agents/worker/transcript.jsonl", "{}\n");
  cleanupOrphanViews(home);
  assert.equal(fs.existsSync(path.join(home, "sessions/ses_dead")), false);
  assert.equal(
    fs.existsSync(path.join(home, "sessions/ses_kept/agents/worker/transcript.jsonl")),
    true,
    "a Session that ran is never removed",
  );
});

test("queued operations give what in-place ones give, in order", async (t) => {
  if (!needViews(t)) return;
  const store = createSandbox({ root: path.join(tempRoot(t), "sandbox") });
  const a = store.openOverlay({ id: "a" });
  const b = store.openOverlay({ id: "b" });
  put(a.view, "a.txt", "a\n");
  put(b.view, "b.txt", "b\n");
  const [ca, again, cb] = await Promise.all([
    store.checkpointAsync(a, { key: "k" }),
    store.checkpointAsync(a, { key: "k" }),
    store.checkpointAsync(b),
  ]);
  assert.equal(again.id, ca.id, "the same key freezes once, also when both calls are queued");
  assert.notEqual(cb.id, ca.id);
  assert.deepEqual(ca.changes, [{ path: "a.txt", kind: "A" }]);
  assert.equal(fs.readFileSync(path.join(a.view, "a.txt"), "utf8"), "a\n", "the worker keeps its work");
  assert.ok(store.verifyLayers().every((layer) => layer.ok));

  const results = await Promise.all([store.integrateAsync(ca), store.integrateAsync(cb)]);
  assert.deepEqual(results.map((result) => result.status), ["applied", "applied"]);
  assert.deepEqual(store.stack(), ["L0001", ca.id, cb.id]);

  store.discardOverlay(a);
  store.discardOverlay(b);
  const flat = await store.flattenAsync();
  assert.deepEqual(flat.layer.changes.map((change) => change.path), ["a.txt", "b.txt"]);
  assert.deepEqual(fs.readdirSync(path.join(store.root, "layers")), [flat.layer.id]);
  assert.deepEqual(leftovers(store), []);
  assert.deepEqual(openSandbox({ root: store.root }).stack(), [flat.layer.id]);
});

test("integrateAsync leaves out Cache paths and what .gitignore matches", async (t) => {
  if (!needViews(t)) return;
  const dir = tempRoot(t);
  const store = await createSandboxAsync(
    { root: path.join(dir, "sandbox"), source: { kind: "clone", url: gitRepo(dir) } },
    { derivedPaths: ["target"] },
  );
  const overlay = store.openOverlay({ id: "w" });
  // The Checkpoint's own .gitignore already counts.
  put(overlay.view, ".gitignore", "/out/\n");
  put(overlay.view, "out/big.o", "o");
  put(overlay.view, "target/cache.o", "o");
  put(overlay.view, "src.txt", "s");
  const result = await store.integrateAsync(await store.checkpointAsync(overlay));
  assert.equal(result.status, "applied");
  const top = store.stack().at(-1) as string;
  assert.deepEqual(fs.readdirSync(path.join(store.root, "layers", top, "tree")).sort(), [".gitignore", "src.txt"]);
});

test("an operation overtaken by a discard, a close or a new view changes nothing", async (t) => {
  if (!needViews(t)) return;
  const root = path.join(tempRoot(t), "sandbox");
  let store = createSandbox({ root });
  const seed = store.openOverlay({ id: "seed" });
  for (let index = 0; index < 300; index += 1) put(seed.view, `d/${index}.txt`, "x".repeat(2000));
  await store.integrateAsync(await store.checkpointAsync(seed));
  store.discardOverlay(seed);
  const before = store.stack();

  const flattening = store.flattenAsync();
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => store.flatten(), /still running/, "nothing runs in place beside a queued operation");
  const late = store.openOverlay({ id: "late" });
  await assert.rejects(flattening, /safe point/);
  assert.deepEqual(store.stack(), before, "the Layers under the new Overlay are still there");
  assert.equal(fs.existsSync(path.join(late.view, "d/299.txt")), true);

  put(late.view, "new.txt", "n");
  const freezing = store.checkpointAsync(late);
  await new Promise((resolve) => setImmediate(resolve));
  store.discardOverlay(late);
  await assert.rejects(freezing);
  assert.equal(Object.keys(store.usage().layers).length, before.length, "no Checkpoint was recorded");

  const last = store.openOverlay({ id: "last" });
  put(last.view, "kept.txt", "k");
  const cut = store.checkpointAsync(last);
  await new Promise((resolve) => setImmediate(resolve));
  store.close();
  await assert.rejects(cut, /was closed/);
  store = openSandbox({ root });
  const resumed = store.openOverlay({ id: "last" });
  assert.equal(fs.readFileSync(path.join(resumed.view, "kept.txt"), "utf8"), "k", "the work is still in the Overlay");
  assert.deepEqual(resumed.checkpoints, []);
  store.close();
});

test("a Checkpoint sees the stack as the Overlay does: the top Layer wins", async (t) => {
  if (!needViews(t)) return;
  const store = createSandbox({ root: path.join(tempRoot(t), "sandbox") });
  const overlay = store.openOverlay({ id: "w" });
  put(overlay.view, "d/a.txt", "1");
  put(overlay.view, "gone.txt", "1");
  fs.chmodSync(path.join(overlay.view, "d"), 0o755);
  store.checkpoint(overlay);
  fs.chmodSync(path.join(overlay.view, "d"), 0o700);
  fs.rmSync(path.join(overlay.view, "gone.txt"));
  store.checkpoint(overlay);
  // Editing a file copies its directory up unchanged: only the file is a change.
  put(overlay.view, "d/a.txt", "2");
  put(overlay.view, "gone.txt", "back");
  assert.deepEqual(store.checkpoint(overlay).changes, [
    { path: "d/a.txt", kind: "M" },
    { path: "gone.txt", kind: "A" },
  ]);
});
