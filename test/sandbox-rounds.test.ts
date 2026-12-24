/** Integrating the Checkpoints of several review rounds when some of their paths are left out. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { fuseMechanism, unmountViewsUnder } from "../src/sandbox/fuse.ts";
import { createSandbox, layerTreePath, openSandbox, type SandboxStore } from "../src/sandbox/store.ts";

function newStore(t: TestContext): SandboxStore | null {
  const mechanism = fuseMechanism();
  if (!mechanism.ok) {
    t.skip(mechanism.reason ?? "no Overlay mechanism");
    return null;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-rounds-"));
  t.after(() => {
    unmountViewsUnder(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const source = path.join(dir, "in");
  fs.mkdirSync(path.join(source, ".git"), { recursive: true });
  fs.writeFileSync(path.join(source, ".gitignore"), "logs/\n");
  fs.mkdirSync(path.join(source, "logs"));
  fs.writeFileSync(path.join(source, "logs", "old.log"), "0");
  fs.writeFileSync(path.join(source, "a.txt"), "0");
  return createSandbox({ root: path.join(dir, "sandbox"), source: { kind: "host-path", path: source }, importRoots: [dir] });
}

test("a second round integrates on a first one that was filtered, or dropped whole", async (t) => {
  const store = newStore(t);
  if (store === null) return;
  const worker = store.openOverlay({ id: "worker" });
  const write = (name: string, content: string): void => fs.writeFileSync(path.join(worker.view, name), content);
  write("logs/old.log", "1");
  write("a.txt", "1");
  const first = await store.checkpointAsync(worker);
  write("logs/old.log", "2");
  const second = await store.checkpointAsync(worker);
  write("a.txt", "3");
  const third = await store.checkpointAsync(worker);

  const statuses = [];
  for (const checkpoint of [first, second, third]) statuses.push((await store.integrateAsync(checkpoint)).status);
  assert.deepEqual(statuses, ["applied", "applied", "applied"]);
  const stack = store.stack();
  assert.equal(stack.length, 3, "the base, the filtered first round and the third; the second had nothing to add");
  assert.equal(fs.readFileSync(path.join(layerTreePath(store.root, stack[2] as string), "a.txt"), "utf8"), "3");

  // A restart replays the Integrations: they are applied already, and stay so.
  store.close();
  const again = openSandbox({ root: store.root });
  for (const checkpoint of [first, second, third]) {
    assert.equal((await again.integrateAsync(checkpoint.id)).status, "applied");
  }
  assert.deepEqual(again.stack(), stack);
});

test("with freshTimes, a Checkpoint overtaken by another gets new mtimes, and one that was not keeps its own", async (t) => {
  const store = newStore(t);
  if (store === null) return;
  const past = new Date("2020-01-02T03:04:05Z");
  const freeze = async (id: string): Promise<string> => {
    const overlay = store.openOverlay({ id });
    fs.writeFileSync(path.join(overlay.view, `${id}.txt`), id);
    fs.utimesSync(path.join(overlay.view, `${id}.txt`), past, past);
    return (await store.checkpointAsync(overlay)).id;
  };
  const [a, b] = [await freeze("a"), await freeze("b")];
  const started = Date.now();
  const first = await store.integrateAsync(a, { freshTimes: true });
  const second = await store.integrateAsync(b, { freshTimes: true });
  assert.ok(first.status === "applied" && first.asIs);
  assert.ok(second.status === "applied" && !second.asIs);
  const mtime = (layer: string, name: string): number => fs.statSync(path.join(layerTreePath(store.root, layer), name)).mtimeMs;
  assert.equal(mtime(store.stack()[1] as string, "a.txt"), past.getTime());
  assert.ok(mtime(store.stack()[2] as string, "b.txt") >= started - 1);
  assert.deepEqual(store.getLayer(store.stack()[2] as string)?.changes, [{ path: "b.txt", kind: "A" }]);
});
