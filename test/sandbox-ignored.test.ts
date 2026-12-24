/**
 * Git-ignored output stays out of Checkpoints without the worker losing it, a
 * reviewer still sees it, and copies keep mtimes and modes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { fuseMechanism, unmountView, unmountViewsUnder } from "../src/sandbox/fuse.ts";
import { createSandbox, openSandbox, overlayUpperPath, storeFilePath, type SandboxStore } from "../src/sandbox/store.ts";

const PAST = new Date("2020-01-02T03:04:05Z");

function put(base: string, relative: string, content: string, mtime?: Date): void {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  if (mtime !== undefined) fs.utimesSync(target, mtime, mtime);
}

function read(base: string, relative: string): string | null {
  try {
    return fs.readFileSync(path.join(base, relative), "utf8");
  } catch {
    return null;
  }
}

/** A Sandbox whose base Layer is a repository that ignores `out/`, `node_modules/` and `*.log`. */
function repoStore(t: TestContext): SandboxStore | null {
  const mechanism = fuseMechanism();
  if (!mechanism.ok) {
    t.skip(mechanism.reason ?? "no Overlay mechanism");
    return null;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-ignored-"));
  t.after(() => {
    unmountViewsUnder(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const source = path.join(dir, "in");
  put(source, ".git/HEAD", "ref: refs/heads/main\n");
  put(source, ".gitignore", "out/\nnode_modules/\n*.log\n");
  put(source, "src/main.c", "int main;\n", PAST);
  put(source, "tracked.log", "tracked although ignored\n");
  fs.chmodSync(path.join(source, "src"), 0o755);
  return createSandbox({ root: path.join(dir, "sandbox"), source: { kind: "host-path", path: source }, importRoots: [dir] });
}

test("a Checkpoint leaves ignored output out; the worker keeps it and the reviewer sees it", async (t) => {
  const store = repoStore(t);
  if (store === null) return;
  const worker = store.openOverlay({ id: "worker" });
  put(worker.view, "src/main.c", "int main2;\n", PAST);
  put(worker.view, "node_modules/x/index.js", "x", PAST);
  put(worker.view, "pkg/node_modules/y/index.js", "y");
  put(worker.view, "src/build.log", "log");
  put(worker.view, "tracked.log", "changed\n");
  fs.chmodSync(path.join(worker.view, "node_modules/x"), 0o555);

  const first = await store.checkpointAsync(worker);
  assert.deepEqual(
    first.changes,
    [
      { path: "src/main.c", kind: "M" },
      { path: "tracked.log", kind: "M" },
    ],
    "a tracked file is a change although a rule matches it; a new directory of ignored output is none",
  );
  assert.equal(read(worker.view, "node_modules/x/index.js"), "x");
  assert.equal(read(worker.view, "pkg/node_modules/y/index.js"), "y");
  assert.equal(read(worker.view, "src/build.log"), "log");
  assert.equal(read(worker.view, "src/main.c"), "int main2;\n");
  assert.equal(fs.statSync(path.join(worker.view, "src/main.c")).mtimeMs, PAST.getTime(), "a build tool sees no change");
  assert.equal(fs.statSync(path.join(worker.view, "node_modules/x/index.js")).mtimeMs, PAST.getTime());
  assert.equal(fs.statSync(path.join(worker.view, "node_modules/x")).mode & 0o777, 0o555);
  assert.equal(fs.statSync(path.join(worker.view, "src")).mode & 0o777, 0o755);

  const review = store.openReviewView(first);
  assert.equal(read(review.view, "node_modules/x/index.js"), "x");
  assert.equal(read(review.view, "src/build.log"), "log");
  assert.equal(read(review.view, "src/main.c"), "int main2;\n");
  put(review.view, "node_modules/x2.js", "the reviewer's");
  assert.equal(read(worker.view, "node_modules/x2.js"), null, "the two do not share it");

  put(worker.view, "node_modules/x3.js", "later");
  const second = await store.checkpointAsync(worker);
  assert.deepEqual(second.changes, []);
  assert.equal(read(review.view, "node_modules/x/index.js"), "x", "an open Review view keeps its copy");
  store.discardView(review);
  await store.checkpointAsync(worker);
  const copies = (): string[] =>
    fs.readdirSync(path.join(store.root, "layers")).filter((id) => fs.existsSync(path.join(store.root, "layers", id, "ignored")));
  assert.equal(copies().includes(second.id), false, "an older Checkpoint's copy is gone");

  assert.equal((await store.integrateAsync(first)).status, "applied");
  store.discardOverlay(worker);
  const flat = await store.flattenAsync();
  assert.ok(!flat.layer.changes.some((change) => /node_modules|build\.log|pkg/.test(change.path)));
  assert.equal(read(path.join(store.root, "layers", flat.layer.id, "tree"), "tracked.log"), "changed\n", "the change is accepted work");
  assert.deepEqual(copies(), []);
});

test("output that stops being ignored enters the next Checkpoint, and deletions still count", async (t) => {
  const store = repoStore(t);
  if (store === null) return;
  const worker = store.openOverlay({ id: "worker" });
  put(worker.view, "out/a.txt", "a");
  await store.checkpointAsync(worker);
  put(worker.view, ".gitignore", "*.log\n");
  fs.rmSync(path.join(worker.view, "tracked.log"));
  assert.deepEqual((await store.checkpointAsync(worker)).changes, [
    { path: ".gitignore", kind: "M" },
    { path: "out", kind: "A" },
    { path: "out/a.txt", kind: "A" },
    { path: "tracked.log", kind: "D" },
  ]);
  assert.equal(read(worker.view, "out/a.txt"), "a");
  assert.equal(read(worker.view, "tracked.log"), null);
});

test("a directory replaced by ignored output still hides what was below it", async (t) => {
  const store = repoStore(t);
  if (store === null) return;
  const worker = store.openOverlay({ id: "worker" });
  fs.rmSync(path.join(worker.view, "src"), { recursive: true });
  put(worker.view, "src/only.log", "log");
  const checkpoint = await store.checkpointAsync(worker);
  assert.deepEqual(checkpoint.changes, [{ path: "src", kind: "O" }]);
  assert.deepEqual(fs.readdirSync(path.join(worker.view, "src")), ["only.log"]);
});

test("a reset that a crash cut short is finished by the next open, with the ignored output", async (t) => {
  const store = repoStore(t);
  if (store === null) return;
  const worker = store.openOverlay({ id: "worker" });
  put(worker.view, "out/a.txt", "a");
  put(worker.view, "node_modules/b.txt", "b");
  put(worker.view, "new.txt", "new");
  await store.checkpointAsync(worker);
  store.close();

  // The state in the middle: the upper was moved aside and one path is back.
  const upper = overlayUpperPath(store.root, "worker");
  unmountView(worker.view);
  const old = path.join(path.dirname(upper), "old");
  fs.mkdirSync(old);
  fs.renameSync(path.join(upper, "out"), path.join(old, "out"));
  put(old, "new.txt", "new");
  const file = storeFilePath(store.root);
  const state = JSON.parse(fs.readFileSync(file, "utf8")) as { overlays: Record<string, Record<string, unknown>> };
  Object.assign(state.overlays.worker as object, { resetPending: true, carried: ["node_modules", "out"] });
  fs.writeFileSync(file, JSON.stringify(state));

  const again = openSandbox({ root: store.root });
  const resumed = again.openOverlay({ id: "worker" });
  assert.equal(read(resumed.view, "out/a.txt"), "a");
  assert.equal(read(resumed.view, "node_modules/b.txt"), "b");
  assert.equal(read(resumed.view, "new.txt"), "new");
  assert.deepEqual(fs.readdirSync(upper).filter((name) => !name.startsWith(".wh.")).sort(), ["node_modules", "out"]);
  assert.equal(fs.existsSync(old), false);
  again.close();
});

test("an Integration that leaves paths out keeps the mode of the directories it needs", (t) => {
  const store = repoStore(t);
  if (store === null) return;
  const worker = store.openOverlay({ id: "worker" });
  put(worker.view, "src/main.c", "changed\n");
  put(worker.view, "src/skip.txt", "skip\n");
  const checkpoint = store.checkpoint(worker);
  store.integrate(checkpoint, { exclude: (rel) => rel === "src/skip.txt" });
  store.discardOverlay(worker);
  const view = store.openOverlay({ id: "look" });
  assert.equal(fs.statSync(path.join(view.view, "src")).mode & 0o777, 0o755);
});
