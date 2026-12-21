/**
 * Seam 2: the Sandbox store, tested directly (no daemon).
 *
 * Every acceptance point of ticket 06 is here:
 * - Overlay isolation between two Agents (host writes and real rootless
 *   Podman Containers bound to the Overlays' views);
 * - Checkpoints being immutable (manifest hash, content, verified layers);
 * - Review-view writes being discarded, and a fresh view never seeing them;
 * - Notes persisting across review rounds and being deleted on acceptance,
 *   invisible to the worker and unreachable from its Container;
 * - Integration applied, or a Conflict naming the paths — deletions, opaque
 *   directories, ancestor/descendant paths and excluded (Cache/gitignored)
 *   paths included;
 * - flattening (content identical, one clean Layer, replaced Layers dropped);
 * - usage numbers proving no full Sandbox copy anywhere;
 * - export (deterministic tar), the git hazard scan and archive.
 *
 * These tests call the store's own mechanism (fuse-overlayfs views). They are
 * written to run inside a macOS Podman VM too: nothing is Linux-only beyond
 * what `scripts/v2/check-macos-overlay.sh` covers, and when the VM lacks
 * `/dev/fuse` or `fuse-overlayfs` the mechanism-dependent tests skip with the
 * documented reason (see `docs/v2/sandbox-store.md`). Container tests need
 * rootless Podman and skip when it is unavailable.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { PodmanRuntime } from "../src/container/podman.ts";
import type { Container, ContainerSpec } from "../src/container/types.ts";
import { fuseMechanism, listMounts, unmountView } from "../src/sandbox/fuse.ts";
import { layerTreePath, createSandbox, openSandbox, type SandboxStore } from "../src/sandbox/store.ts";
import { SandboxError, type Checkpoint, type Overlay, type ReviewView } from "../src/sandbox/types.ts";
import { listXattrs, readXattr, resetXattrHelper, xattrAvailable } from "../src/sandbox/xattr.ts";
import { resolveAgentPath } from "../src/tools/paths.ts";
import { fuseMountsUnder } from "./helpers/sandbox.ts";

/** A temp directory the test owns, with every mount under it unmounted before removal. */
function tempRoot(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      for (const mount of listMounts()) {
        if (mount.mountPoint.startsWith(dir)) {
          try {
            unmountView(mount.mountPoint);
          } catch {
            // best effort
          }
        }
      }
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // a failed-test order-of-cleanup leftover; the global teardown sweeps
        // pat-a-mat-* mounts, processes and directories again
      }
    }
  });
  return dir;
}

interface StoreFixture {
  /** The temp directory holding the store and anything beside it. */
  dir: string;
  root: string;
  store: SandboxStore;
}

function newStore(t: { after: (fn: () => void) => void }): StoreFixture {
  const dir = tempRoot(t, "pat-a-mat-store-");
  const root = path.join(dir, "sandbox");
  const store = createSandbox({ root });
  return { dir, root, store };
}

/** Write a file (and its parents) through a host directory. */
function put(base: string, relative: string, content: string): void {
  const target = path.join(base, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function get(base: string, relative: string): string {
  return fs.readFileSync(path.join(base, ...relative.split("/")), "utf8");
}

function has(base: string, relative: string): boolean {
  return fs.existsSync(path.join(base, ...relative.split("/")));
}

/** Is the platform's Overlay mechanism (fuse-overlayfs) available here? */
function requireMechanism(t: { skip: (reason: string) => void }): boolean {
  const mechanism = fuseMechanism();
  if (!mechanism.ok) {
    t.skip(mechanism.reason ?? "fuse-overlayfs is unavailable");
    return false;
  }
  return true;
}

/** Is rootless Podman usable here? */
function requirePodman(t: { skip: (reason: string) => void }): boolean {
  const result = spawnSync("podman", ["--version"], { encoding: "utf8" });
  if (result.error !== undefined || result.status !== 0) {
    t.skip("rootless Podman is unavailable on this host");
    return false;
  }
  return true;
}

let overlayCounter = 0;

/** Seed a base Layer with `seed(view)` and leave a one-Layer flattened stack. */
function seedBase(store: SandboxStore, seed: (view: string) => void): void {
  overlayCounter += 1;
  const overlay = store.openOverlay({ id: `seed-${overlayCounter}`, label: "seed" });
  seed(overlay.view);
  const checkpoint = store.checkpoint(overlay, { label: "seed" });
  const integrated = store.integrate(checkpoint);
  assert.equal(integrated.status, "applied");
  store.discardOverlay(overlay);
  store.flatten();
  assert.equal(store.stack().length, 1);
}

/** A fixture's branch: an Overlay on `base` (empty = the current stack), frozen into a Checkpoint. */
function branch(store: SandboxStore, id: string, work: (view: string) => void, base?: string[]): Checkpoint {
  overlayCounter += 1;
  const overlay = store.openOverlay({ id: `${id}-${overlayCounter}`, label: id, ...(base === undefined ? {} : { base }) });
  work(overlay.view);
  const checkpoint = store.checkpoint(overlay, { key: id });
  store.discardOverlay(overlay);
  return checkpoint;
}

/** Names in a ustar tar archive (test-side reader for the baseline export). */
function tarNames(file: string): string[] {
  const buffer = fs.readFileSync(file);
  const names: string[] = [];
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const block = buffer.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const name = block
      .subarray(0, 100)
      .toString("utf8")
      .replace(/\0.*$/s, "");
    const prefix = block
      .subarray(345, 500)
      .toString("utf8")
      .replace(/\0.*$/s, "");
    const sizeField = block
      .subarray(124, 136)
      .toString("ascii")
      .replace(/\0.*$/s, "")
      .trim();
    const size = Number.parseInt(sizeField === "" ? "0" : sizeField, 8);
    const type = String.fromCharCode(block[156] ?? 0);
    if (type !== "x") names.push(prefix === "" ? name : `${prefix}/${name}`);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

function containerSpec(
  sessionId: string,
  slot: string,
  image: string,
  sandbox: string,
  scratchRoot: string,
  notes?: string,
): ContainerSpec {
  const scratch = path.join(scratchRoot, slot);
  fs.mkdirSync(scratch, { recursive: true });
  return {
    sessionId,
    slot,
    image,
    sandbox: { host: sandbox, readOnly: false },
    scratch: { host: scratch },
    ...(notes === undefined ? {} : { notes: { host: notes } }),
  };
}

// ---------------------------------------------------------------------------
// create, open and the store's basic shape
// ---------------------------------------------------------------------------

test("create makes an empty Sandbox, refuses a second create, and open finds only a real store", (t) => {
  const root = path.join(tempRoot(t, "pat-a-mat-store-"), "sandbox");
  assert.throws(
    () => openSandbox({ root }),
    (error: unknown) => error instanceof SandboxError && error.code === "not_found",
  );
  // A source that cannot be used fails clearly and leaves no store behind. The
  // four sources themselves are tested in `test/sandbox-sources.test.ts`.
  for (const [source, code] of [
    [{ kind: "clone", url: "" }, "invalid_source"],
    [{ kind: "host-path", path: "/tmp/somewhere" }, "import_root_denied"],
    [{ kind: "archive", file: "/tmp/some.tar" }, "invalid_source"],
  ] as const) {
    assert.throws(
      () => createSandbox({ root, source }),
      (error: unknown) => error instanceof SandboxError && error.code === code,
    );
    assert.equal(fs.existsSync(root), false, "a refused create leaves no store behind");
  }

  const store = createSandbox({ root });
  assert.equal(store.stack().length, 1, "an empty Sandbox is one empty base Layer");
  const base = store.getLayer(store.stack()[0] as string);
  assert.equal(base?.kind, "base");
  assert.deepEqual(base?.changes, []);
  assert.equal(store.usage().totalBytes, 0);
  assert.equal(store.usage().stackBytes, 0);
  assert.throws(
    () => createSandbox({ root }),
    (error: unknown) => error instanceof SandboxError && error.code === "already_exists",
  );

  const reopened = openSandbox({ root });
  assert.deepEqual(reopened.stack(), store.stack());
  assert.equal(reopened.verifyLayers().every((layer) => layer.ok), true);
});

test("two Sessions' stores have their own mount points and views, even with the same Overlay id", (t) => {
  if (!requireMechanism(t)) return;
  const one = newStore(t);
  const two = newStore(t);
  assert.notEqual(one.root, two.root);
  const a = one.store.openOverlay({ id: "worker" });
  const b = two.store.openOverlay({ id: "worker" });
  assert.notEqual(a.view, b.view, "the mount point names the Session's store root, so two Sessions never collide");
  assert.deepEqual(fuseMountsUnder(one.root), [a.view]);
  assert.deepEqual(fuseMountsUnder(two.root), [b.view]);
  put(a.view, "only-a.txt", "from Session one\n");
  assert.equal(has(b.view, "only-a.txt"), false, "two Sessions with the same Overlay id stay isolated");
  assert.equal(has(a.view, "only-a.txt"), true);
  one.store.discardOverlay(a);
  two.store.discardOverlay(b);
  assert.deepEqual(fuseMountsUnder(one.root), []);
  assert.deepEqual(fuseMountsUnder(two.root), []);
});

// ---------------------------------------------------------------------------
// Overlay isolation between two Agents
// ---------------------------------------------------------------------------

test("two Overlays are isolated from each other: writes and Checkpoints stay private", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  seedBase(store, (view) => {
    put(view, "shared.txt", "base shared\n");
    put(view, "keep/one.txt", "keep one\n");
  });

  const a = store.openOverlay({ id: "agent-a", label: "worker A" });
  const b = store.openOverlay({ id: "agent-b", label: "worker B" });

  put(a.view, "shared.txt", "from A\n");
  put(a.view, "only-a.txt", "A\n");
  put(b.view, "shared.txt", "from B\n");
  put(b.view, "only-b.txt", "B\n");

  // Each Overlay's view sees its own writes and the base, never the other's.
  assert.equal(get(a.view, "shared.txt"), "from A\n");
  assert.equal(get(a.view, "only-a.txt"), "A\n");
  assert.equal(has(a.view, "only-b.txt"), false);
  assert.equal(get(b.view, "shared.txt"), "from B\n");
  assert.equal(get(b.view, "only-b.txt"), "B\n");
  assert.equal(has(b.view, "only-a.txt"), false);
  assert.equal(get(a.view, "keep/one.txt"), "keep one\n", "the base Layer is visible in both");

  // Host uppers are separate; neither holds the other's files.
  assert.equal(fs.existsSync(path.join(a.upper, "only-b.txt")), false);
  assert.equal(fs.existsSync(path.join(b.upper, "only-a.txt")), false);
  assert.equal(fs.readFileSync(path.join(a.upper, "shared.txt"), "utf8"), "from A\n");
  assert.equal(fs.readFileSync(path.join(b.upper, "shared.txt"), "utf8"), "from B\n");

  const ca = store.checkpoint(a, { key: "a" });
  const cb = store.checkpoint(b, { key: "b" });
  assert.deepEqual(
    ca.changes.map((change) => `${change.kind} ${change.path}`).sort(),
    ["A only-a.txt", "M shared.txt"],
    "Checkpoint A holds only A's delta",
  );
  assert.deepEqual(
    cb.changes.map((change) => `${change.kind} ${change.path}`).sort(),
    ["A only-b.txt", "M shared.txt"],
    "Checkpoint B holds only B's delta",
  );
  // Neither Checkpoint holds the base files, so neither is a full copy.
  const baseBytes = "base shared\n".length + "keep one\n".length;
  assert.ok(ca.bytes < baseBytes, `Checkpoint A is a delta (${ca.bytes} bytes vs base ${baseBytes})`);
  assert.ok(cb.bytes < baseBytes, `Checkpoint B is a delta (${cb.bytes} bytes vs base ${baseBytes})`);
  assert.equal(store.verifyLayer(ca.id).ok, true);
  assert.equal(store.verifyLayer(cb.id).ok, true);
  // The base Layer was never modified by either Overlay.
  const base = store.stack()[0] as string;
  assert.equal(store.verifyLayer(base).ok, true);
});

test("two Overlays in two real Containers cannot see each other's work", async (t) => {
  if (!requireMechanism(t) || !requirePodman(t)) return;
  const envHome = tempRoot(t, "pat-a-mat-store-env-");
  const runtime = new PodmanRuntime({});
  const image = await runtime.ensureEnvironment(envHome);
  const { dir, root, store } = newStore(t);
  seedBase(store, (view) => {
    put(view, "shared.txt", "base shared\n");
    put(view, "keep.txt", "keep\n");
  });

  const a = store.openOverlay({ id: "agent-a" });
  const b = store.openOverlay({ id: "agent-b" });
  const containerA = runtime.create(containerSpec("ses_seam2_iso", "agent-a", image.tag, a.view, dir));
  const containerB = runtime.create(containerSpec("ses_seam2_iso", "agent-b", image.tag, b.view, dir));
  t.after(async () => {
    await containerA.remove().catch(() => {});
    await containerB.remove().catch(() => {});
  });

  const startA = await containerA.exec([
    "bash",
    "-c",
    "cat /sandbox/shared.txt; echo from-a > /sandbox/shared.txt; echo only-a > /sandbox/only-a.txt",
  ]);
  assert.equal(startA.exitCode, 0, startA.stderr);
  const startB = await containerB.exec([
    "bash",
    "-c",
    "cat /sandbox/shared.txt; echo from-b > /sandbox/shared.txt; echo only-b > /sandbox/only-b.txt",
  ]);
  assert.equal(startB.exitCode, 0, startB.stderr);
  assert.equal(startA.stdout.toString("utf8"), "base shared\n");
  assert.equal(startB.stdout.toString("utf8"), "base shared\n", "B did not see A's write");

  const lookA = await containerA.exec([
    "bash",
    "-c",
    "cat /sandbox/shared.txt; if [ -e /sandbox/only-b.txt ]; then echo leaked-b; else echo no-b; fi; cat /sandbox/keep.txt",
  ]);
  assert.equal(lookA.stdout.toString("utf8"), "from-a\nno-b\nkeep\n");
  const lookB = await containerB.exec([
    "bash",
    "-c",
    "cat /sandbox/shared.txt; if [ -e /sandbox/only-a.txt ]; then echo leaked-a; else echo no-a; fi",
  ]);
  assert.equal(lookB.stdout.toString("utf8"), "from-b\nno-a\n");

  // Removing one Container leaves its Overlay's view and upper intact; a fresh
  // Container on the same Overlay sees its work and still not the other's.
  await containerA.remove();
  const containerA2 = runtime.create(containerSpec("ses_seam2_iso", "agent-a", image.tag, a.view, dir));
  t.after(async () => {
    await containerA2.remove().catch(() => {});
  });
  const again = await containerA2.exec([
    "bash",
    "-c",
    "cat /sandbox/shared.txt; cat /sandbox/only-a.txt; if [ -e /sandbox/only-b.txt ]; then echo leaked-b; else echo no-b; fi",
  ]);
  assert.equal(again.stdout.toString("utf8"), "from-a\nonly-a\nno-b\n");
  await containerA2.remove();
  await containerB.remove();
  void root;
});

// ---------------------------------------------------------------------------
// Checkpoints are immutable
// ---------------------------------------------------------------------------

test("a Checkpoint is immutable: later Overlay writes, review writes and Integration never change it", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  const overlay = store.openOverlay({ id: "worker" });
  put(overlay.view, "doc.txt", "round one\n");
  put(overlay.view, "extra.txt", "extra one\n");
  const checkpoint = store.checkpoint(overlay);
  const tree = layerTreePath(store.root, checkpoint.id);
  assert.equal(get(tree, "doc.txt"), "round one\n");
  const manifestBefore = store.verifyLayer(checkpoint.id);
  assert.equal(manifestBefore.ok, true);

  // The Overlay was reset over the Checkpoint: its next writes are a fresh
  // delta and never touch the Checkpoint.
  put(overlay.view, "doc.txt", "round two\n");
  put(overlay.view, "later.txt", "later\n");
  fs.rmSync(path.join(overlay.view, "extra.txt"));
  assert.equal(get(tree, "doc.txt"), "round one\n", "the Checkpoint's file did not change");
  assert.equal(has(tree, "later.txt"), false, "later Overlay writes never land in the Checkpoint");
  assert.equal(has(tree, "extra.txt"), true, "deleting in the Overlay does not touch the Checkpoint");
  assert.equal(store.verifyLayer(checkpoint.id).actual, manifestBefore.expected);

  // A fresh Review view of the Checkpoint does not see the later Overlay writes.
  const view = store.openReviewView(checkpoint);
  assert.equal(get(view.view, "doc.txt"), "round one\n");
  assert.equal(get(view.view, "extra.txt"), "extra one\n");
  assert.equal(has(view.view, "later.txt"), false);
  store.discardView(view);
  assert.equal(store.verifyLayer(checkpoint.id).ok, true);

  // Integrating both Checkpoints adds Layers but leaves them byte-for-byte as
  // they were.
  const second = store.checkpoint(overlay);
  assert.equal(store.verifyLayer(checkpoint.id).ok, true, "the first Checkpoint survived the second freeze");
  assert.equal(store.integrate(checkpoint).status, "applied");
  assert.equal(store.verifyLayer(checkpoint.id).ok, true, "Integration did not rewrite the Checkpoint");
  assert.equal(store.integrate(second).status, "applied");
  assert.equal(store.verifyLayer(second.id).ok, true);
  assert.equal(store.verifyLayers().every((layer) => layer.ok), true);
  store.discardOverlay(overlay);
});

test("a Checkpoint's key is idempotent: the same key returns the same Checkpoint without freezing again", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  const overlay = store.openOverlay({ id: "worker" });
  put(overlay.view, "a.txt", "one\n");
  const first = store.checkpoint(overlay, { key: "submit:1" });
  put(overlay.view, "b.txt", "two\n");
  const same = store.checkpoint(overlay, { key: "submit:1" });
  assert.equal(same.id, first.id, "the recorded key returns the recorded Checkpoint");
  assert.equal(has(layerTreePath(store.root, first.id), "b.txt"), false, "no second freeze happened");
  const next = store.checkpoint(overlay, { key: "submit:2" });
  assert.notEqual(next.id, first.id);
  assert.deepEqual(
    next.changes.map((change) => `${change.kind} ${change.path}`),
    ["A b.txt"],
    "the next Checkpoint holds only what changed after the first",
  );
  store.discardOverlay(overlay);
});

// ---------------------------------------------------------------------------
// Review views: fresh, discarded writes; Notes persisting and deleted
// ---------------------------------------------------------------------------

test("Review view writes are discarded: visible inside the view, gone with it, Checkpoint unchanged", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  seedBase(store, (view) => {
    put(view, "result.txt", "worker result\n");
    put(view, "keep/one.txt", "keep one\n");
    put(view, "op/x.txt", "op x\n");
  });
  const overlay = store.openOverlay({ id: "worker" });
  put(overlay.view, "result.txt", "worker result, round 2\n");
  fs.rmSync(path.join(overlay.view, "op"), { recursive: true });
  fs.mkdirSync(path.join(overlay.view, "op"));
  put(overlay.view, "op/z.txt", "op z\n");
  const checkpoint = store.checkpoint(overlay);
  assert.equal(store.integrate(checkpoint).status, "applied");
  store.discardOverlay(overlay);
  const manifest = store.verifyLayer(checkpoint.id).expected;

  const round1: ReviewView = store.openReviewView(checkpoint);
  assert.equal(get(round1.view, "result.txt"), "worker result, round 2\n");
  assert.equal(get(round1.view, "op/z.txt"), "op z\n", "the opaque directory replaced the lower one");
  assert.equal(has(round1.view, "op/x.txt"), false);
  assert.equal(store.usage().viewBytes, 0, "an untouched Review view holds no data");

  // Writes inside the Review view succeed and are visible there.
  const scratch = "review scratch\n";
  const tampered = "tampered\n";
  put(round1.view, "scratch.txt", scratch);
  put(round1.view, "result.txt", tampered);
  fs.rmSync(path.join(round1.view, "keep/one.txt"));
  assert.equal(get(round1.view, "result.txt"), tampered);
  assert.equal(get(round1.view, "scratch.txt"), scratch);
  assert.equal(has(round1.view, "keep/one.txt"), false);
  assert.ok(
    store.usage().viewBytes >= scratch.length + tampered.length,
    `usage counts the view's writes (${store.usage().viewBytes})`,
  );

  store.discardView(round1);
  assert.equal(store.usage().viewBytes, 0, "discarding the view removes its upper directory");
  assert.equal(store.verifyLayer(checkpoint.id).actual, manifest, "the Checkpoint manifest is unchanged");

  // A fresh Review view over the same Checkpoint sees none of those writes.
  const round2 = store.openReviewView(checkpoint);
  assert.equal(get(round2.view, "result.txt"), "worker result, round 2\n");
  assert.equal(has(round2.view, "scratch.txt"), false);
  assert.equal(get(round2.view, "keep/one.txt"), "keep one\n", "the discarded deletion is gone");
  assert.equal(has(round2.view, "op/x.txt"), false, "the opaque directory still hides the lower file");
  store.discardView(round2);
  assert.equal(store.verifyLayer(checkpoint.id).actual, manifest);
});

test("Notes persist across review rounds, stay outside the Layers, and are deleted on acceptance", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  const overlay = store.openOverlay({ id: "worker" });
  put(overlay.view, "result.txt", "work\n");
  const checkpoint = store.checkpoint(overlay);
  store.discardOverlay(overlay);

  const round1 = store.openReviewView(checkpoint, { notes: "reviewer" });
  assert.ok(round1.notes !== null);
  const notes1 = round1.notes as string;
  put(notes1, "check.txt", "verified with grep; round one\n");
  const notesBytes = "verified with grep; round one\n".length;
  assert.equal(store.usage().notesBytes, notesBytes, "Notes are counted separately from Layers");
  store.discardView(round1);
  assert.equal(has(round1.view, "check.txt"), false, "Notes are not in the Review view");

  // Round 2 gets a fresh view and the same Notes.
  const round2 = store.openReviewView(checkpoint, { notes: "reviewer" });
  assert.equal(get(round2.notes as string, "check.txt"), "verified with grep; round one\n");
  put(round2.notes as string, "check.txt", "verified with grep; round one\nand read again\n");
  store.discardView(round2);

  // A worker Overlay never contains the Notes: they live outside every Layer.
  const worker = store.openOverlay({ id: "after" });
  assert.equal(has(worker.view, "check.txt"), false);
  assert.equal(has(worker.view, "notes"), false);
  // A worker Container has no Notes root at all, so its tools refuse /notes.
  const scratchPath = path.join(path.dirname(worker.upper), "scratch");
  assert.throws(
    () => resolveAgentPath({ sandbox: worker.view, scratch: scratchPath }, "/notes/check.txt"),
    /escapes the Container view/,
  );
  assert.equal(
    resolveAgentPath({ sandbox: worker.view, scratch: scratchPath, notes: notes1 }, "/notes/check.txt").root,
    "/notes",
    "a reviewer's Container view does expose /notes",
  );
  store.discardOverlay(worker);

  // A second Notes area is separate; deleting one leaves the other.
  const other = store.openNotes("other-reviewer");
  put(other, "own.txt", "x\n");
  assert.equal(store.deleteNotes("reviewer"), true);
  assert.equal(fs.existsSync(path.join(store.root, "notes", "reviewer")), false, "the Notes directory is gone from disk");
  assert.equal(store.notesPath("reviewer"), null);
  assert.equal(store.usage().notesBytes, 2, "only the other Notes area (own.txt: 2 bytes) is left");
  assert.equal(store.deleteNotes("other-reviewer"), true);
  assert.equal(store.usage().notesBytes, 0);
  assert.equal(store.deleteNotes("reviewer"), false, "deleting deleted Notes is a no-op");
  assert.equal(store.stack().includes(checkpoint.id), false, "Notes never entered the stack");
});

// ---------------------------------------------------------------------------
// Integration: applied, or a Conflict with paths
// ---------------------------------------------------------------------------

test("Integration applies disjoint Checkpoints fast-forward and refuses overlapping ones with paths", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  seedBase(store, (view) => {
    put(view, "shared.txt", "base shared\n");
    put(view, "one.txt", "one\n");
    put(view, "two.txt", "two\n");
  });
  const base = store.stack()[0] as string;

  const ca = branch(store, "a", (view) => {
    put(view, "a.txt", "a\n");
    put(view, "shared.txt", "A's shared\n");
  });
  const cb = branch(store, "b", (view) => {
    put(view, "b.txt", "b\n");
  });
  const cc = branch(store, "c", (view) => {
    put(view, "c.txt", "c\n");
    put(view, "shared.txt", "C's shared\n");
  });
  assert.deepEqual(ca.base, [base]);

  // A first: its base is the current stack, so it always applies.
  assert.equal(store.integrate(ca).status, "applied");
  // B branched from the same base; nothing it changed overlapped A.
  const appliedB = store.integrate(cb);
  assert.equal(appliedB.status, "applied");
  assert.deepEqual(store.stack().slice(-2), [ca.id, cb.id]);
  // C branched from the same base and changes shared.txt, which A changed.
  const conflictC = store.integrate(cc);
  assert.equal(conflictC.status, "conflict");
  if (conflictC.status === "conflict") {
    assert.deepEqual(conflictC.paths, ["shared.txt"], "the Conflict names the overlapping path");
    assert.equal(conflictC.checkpointId, cc.id);
  }
  assert.equal(store.stack().includes(cc.id), false, "nothing is applied on a Conflict");
  assert.equal(store.stack().includes(ca.id), true);

  // Integrating again is idempotent; the stack did not gain a duplicate.
  const again = store.integrate(ca);
  assert.equal(again.status, "applied");
  assert.equal(store.stack().filter((id) => id === ca.id).length, 1);
  // Both Checkpoints are still byte-identical.
  assert.equal(store.verifyLayer(ca.id).ok, true);
  assert.equal(store.verifyLayer(cb.id).ok, true);

  // A fresh Overlay sees the integrated content of A and B, never C's.
  const viewer = store.openOverlay({ id: "viewer" });
  assert.equal(get(viewer.view, "shared.txt"), "A's shared\n");
  assert.equal(get(viewer.view, "a.txt"), "a\n");
  assert.equal(get(viewer.view, "b.txt"), "b\n");
  assert.equal(has(viewer.view, "c.txt"), false);
  assert.equal(get(viewer.view, "one.txt"), "one\n");
  assert.equal(get(viewer.view, "two.txt"), "two\n");
  store.discardOverlay(viewer);

  // A Checkpoint whose base is not a prefix of the current stack cannot be
  // fast-forwarded: it is a Conflict naming its changed paths.
  const odd = store.openOverlay({ id: "odd-base", base: [cb.id] });
  put(odd.view, "stale.txt", "stale\n");
  const stale = store.checkpoint(odd, { key: "stale" });
  store.discardOverlay(odd);
  assert.deepEqual(stale.base, [cb.id]);
  const staleResult = store.integrate(stale);
  assert.equal(staleResult.status, "conflict");
  if (staleResult.status === "conflict") {
    assert.deepEqual(staleResult.paths, ["stale.txt"]);
  }
  assert.equal(store.stack().includes(stale.id), false);
});

test("Integration Conflicts cover deletions, opaque directories and ancestor paths", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  seedBase(store, (view) => {
    put(view, "keep.txt", "keep\n");
    put(view, "file.txt", "file\n");
    put(view, "dir/one.txt", "one\n");
    put(view, "op/x.txt", "op x\n");
  });

  // Deletion of a file vs a modification of it.
  const deleter = branch(store, "delete-keep", (view) => fs.rmSync(path.join(view, "keep.txt")));
  const editor = branch(store, "edit-keep", (view) => put(view, "keep.txt", "changed\n"));
  assert.equal(store.integrate(deleter).status, "applied", "the deletion applies first");
  const deletionConflict = store.integrate(editor);
  assert.equal(deletionConflict.status, "conflict");
  if (deletionConflict.status === "conflict") {
    assert.deepEqual(deletionConflict.paths, ["keep.txt"], "deletion vs modification conflicts on keep.txt");
  }
  store.flatten();

  // Deletion of a directory vs a file added under it (ancestor path).
  const dirDeleter = branch(store, "delete-dir", (view) => fs.rmSync(path.join(view, "dir"), { recursive: true }));
  const dirAdder = branch(store, "add-in-dir", (view) => put(view, "dir/new.txt", "new\n"));
  assert.equal(store.integrate(dirDeleter).status, "applied");
  const dirConflict = store.integrate(dirAdder);
  assert.equal(dirConflict.status, "conflict");
  if (dirConflict.status === "conflict") {
    assert.deepEqual(dirConflict.paths, ["dir", "dir/new.txt"], "a removed directory conflicts with a change under it");
  }
  store.flatten();

  // An opaque directory vs a change under it.
  const opaque = branch(store, "opaque", (view) => {
    fs.rmSync(path.join(view, "op"), { recursive: true });
    fs.mkdirSync(path.join(view, "op"));
    put(view, "op/z.txt", "z\n");
  });
  const opChild = branch(store, "op-child", (view) => put(view, "op/y.txt", "y\n"));
  assert.equal(store.integrate(opaque).status, "applied");
  const opaqueConflict = store.integrate(opChild);
  assert.equal(opaqueConflict.status, "conflict");
  if (opaqueConflict.status === "conflict") {
    assert.deepEqual(opaqueConflict.paths, ["op", "op/y.txt"], "an opaque directory conflicts with paths under it");
  }
  store.flatten();

  // Replacing a file with a directory is an opaque directory change too: both
  // branches do it, so their changes conflict on the path and the child.
  const toDirA = branch(store, "to-dir-a", (view) => {
    fs.rmSync(path.join(view, "file.txt"));
    fs.mkdirSync(path.join(view, "file.txt"));
    put(view, "file.txt/inside.txt", "inside\n");
  });
  const toDirB = branch(store, "to-dir-b", (view) => {
    fs.rmSync(path.join(view, "file.txt"));
    fs.mkdirSync(path.join(view, "file.txt"));
    put(view, "file.txt/other.txt", "other\n");
  });
  assert.equal(store.integrate(toDirA).status, "applied");
  const typeConflict = store.integrate(toDirB);
  assert.equal(typeConflict.status, "conflict");
  if (typeConflict.status === "conflict") {
    assert.ok(typeConflict.paths.includes("file.txt"));
  }
  store.flatten();

  // An exclusion predicate keeps given paths out of Conflict detection (the
  // hook tickets 08 and 21 use for Cache paths and .gitignored files) AND out
  // of the integrated Layer (ticket 21): a Checkpoint whose every change is
  // excluded adds no Layer at all.
  const e1 = branch(store, "excl-1", (view) => put(view, "keep.txt", "one\n"));
  const e2 = branch(store, "excl-2", (view) => put(view, "keep.txt", "two\n"));
  assert.equal(store.integrate(e1).status, "applied");
  assert.equal(store.integrate(e2).status, "conflict", "without an exclusion the overlap conflicts");
  const stackBefore = store.stack();
  const excludedResult = store.integrate(e2, { exclude: (path) => path === "keep.txt" });
  assert.equal(excludedResult.status, "applied", "an excluded path never causes a Conflict");
  assert.deepEqual(store.stack(), stackBefore, "a Checkpoint whose every change is excluded adds no Layer");
  assert.equal(store.stack().includes(e2.id), false);
  // The Checkpoint itself is untouched: a Review view of it still shows its side.
  assert.deepEqual(
    e2.changes.map((change) => change.path),
    ["keep.txt"],
  );
});

test("excluded paths are dropped at Integration: they never conflict, never land in a Layer and never delete a file", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  seedBase(store, (view) => {
    put(view, "keep.txt", "base keep\n");
    put(view, "target/old.o", "base output\n");
    put(view, "build.log", "base log\n");
  });
  // What the Factory passes for a repository's build output (ticket 21): here
  // a plain predicate, so the store's own rules are what is under test.
  const exclude = (path: string): boolean => path === "target" || path.startsWith("target/") || path.endsWith(".log");

  // Two branches that both build into target/ and both touch a log file.
  const a = branch(store, "output-a", (view) => {
    put(view, "target/a.o", "A's output\n");
    put(view, "real-a.txt", "a\n");
    put(view, "build.log", "A's log\n");
  });
  const b = branch(store, "output-b", (view) => {
    put(view, "target/b.o", "B's output\n");
    put(view, "real-b.txt", "b\n");
    fs.rmSync(path.join(view, "build.log"));
  });

  // A integrates: the Layer is a filtered copy holding only the kept change.
  const appliedA = store.integrate(a, { exclude });
  assert.equal(appliedA.status, "applied");
  const topA = store.stack().at(-1) as string;
  assert.notEqual(topA, a.id, "the integrated Layer is a filtered copy of the Checkpoint");
  assert.deepEqual(store.getLayer(topA)?.changes.map((change) => change.path), ["real-a.txt"]);
  assert.equal(store.verifyLayer(topA).ok, true, "the filtered Layer's manifest hash is its own");
  assert.equal(store.verifyLayer(a.id).ok, true, "and the Checkpoint itself is untouched");

  // B integrates too: no Conflict, because every path both sides changed is excluded.
  const appliedB = store.integrate(b, { exclude });
  assert.equal(appliedB.status, "applied", "two children's gitignored build output never conflicts");
  const topB = store.stack().at(-1) as string;
  assert.deepEqual(store.getLayer(topB)?.changes.map((change) => change.path), ["real-b.txt"]);

  // Neither the new output nor a deletion of an ignored file reaches the Sandbox.
  store.flatten();
  const view = store.openOverlay({ id: "check-output" });
  assert.equal(has(view.view, "real-a.txt"), true);
  assert.equal(has(view.view, "real-b.txt"), true);
  assert.equal(has(view.view, "target/a.o"), false, "A's build output was dropped");
  assert.equal(has(view.view, "target/b.o"), false, "B's build output was dropped");
  assert.equal(get(view.view, "target/old.o"), "base output\n", "the file that was already there is untouched");
  assert.equal(get(view.view, "build.log"), "base log\n", "a dropped deletion never removes a file");
  store.discardOverlay(view)

  // A Checkpoint whose every change is excluded adds no Layer at all.
  const onlyOutput = branch(store, "only-output", (view) => put(view, "target/c.o", "C's output\n"));
  const before = store.stack();
  assert.equal(store.integrate(onlyOutput, { exclude }).status, "applied");
  assert.deepEqual(store.stack(), before, "nothing was added to the stack");
  assert.equal(store.integrate(onlyOutput, { exclude }).status, "applied", "and integrating again is still applied");
});

// ---------------------------------------------------------------------------
// Flattening
// ---------------------------------------------------------------------------

test("flattening writes one clean Layer with the combined content and drops the replaced Layers", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  const seed = store.openOverlay({ id: "seed" });
  put(seed.view, "keep/one.txt", "keep one\n");
  put(seed.view, "data.bin", "a".repeat(100_000));
  put(seed.view, "gone.txt", "gone\n");
  put(seed.view, "op/x.txt", "op x\n");
  const c0 = store.checkpoint(seed);
  assert.equal(store.integrate(c0).status, "applied");
  store.discardOverlay(seed);

  // A second Checkpoint overwrites the big file with a small one, deletes a
  // file and replaces a directory with an opaque directory.
  const edit = store.openOverlay({ id: "edit" });
  put(edit.view, "data.bin", "b".repeat(50_000));
  fs.rmSync(path.join(edit.view, "gone.txt"));
  fs.rmSync(path.join(edit.view, "op"), { recursive: true });
  fs.mkdirSync(path.join(edit.view, "op"));
  put(edit.view, "op/z.txt", "op z\n");
  const c1 = store.checkpoint(edit);
  assert.equal(store.integrate(c1).status, "applied");
  store.discardOverlay(edit);

  const before = store.usage();
  assert.ok(before.layers.length >= 3, `stack Layers before flatten: ${JSON.stringify(before.layers.map((l) => l.id))}`);
  assert.ok(before.totalBytes >= 150_000, `the replaced Layers still hold their bytes (${before.totalBytes})`);

  const flattened = store.flatten();
  assert.equal(store.stack().length, 1, "the stack is one Layer after flatten");
  assert.equal(store.stack()[0], flattened.layer.id);
  assert.equal(flattened.layer.kind, "flattened");
  assert.ok(flattened.removedLayers.length >= 2, "the replaced Layers were reported");
  for (const id of flattened.removedLayers) {
    assert.equal(fs.existsSync(path.join(store.root, "layers", id)), false, `replaced Layer ${id} is gone`);
  }
  const after = store.usage();
  assert.equal(after.layers.length, 1);
  assert.equal(after.totalBytes, after.stackBytes);
  assert.ok(after.totalBytes < before.totalBytes / 2, `usage fell from ${before.totalBytes} to ${after.totalBytes}`);
  assert.equal(after.totalBytes, 50_000 + "keep one\n".length + "op z\n".length);

  const tree = layerTreePath(store.root, flattened.layer.id);
  assert.equal(get(tree, "data.bin"), "b".repeat(50_000));
  assert.equal(get(tree, "keep/one.txt"), "keep one\n");
  assert.equal(get(tree, "op/z.txt"), "op z\n");
  assert.equal(has(tree, "gone.txt"), false, "a deleted file is simply absent");
  assert.equal(has(tree, "op/x.txt"), false, "an opaque directory's hidden lower file is absent");
  assert.equal(has(tree, "op/.wh..wh..opq"), false);
  assert.equal(has(tree, "op/.wh..opq"), false);
  // No whiteout nodes, no device nodes, no helper names, no overlay xattrs.
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const st = fs.lstatSync(abs);
      assert.equal(st.isCharacterDevice(), false, `flattened Layer holds a device node at ${abs}`);
      assert.equal(name.startsWith(".wh."), false, `flattened Layer holds a helper name at ${abs}`);
      for (const xattr of listXattrs(abs)) {
        assert.ok(
          !xattr.startsWith("user.overlay.") && !xattr.startsWith("user.fuseoverlayfs."),
          `flattened Layer holds overlay xattr ${xattr} at ${abs}`,
        );
      }
      if (st.isDirectory()) walk(abs);
    }
  };
  walk(tree);
  assert.equal(store.verifyLayer(flattened.layer.id).ok, true);

  // A fresh Overlay over the flattened Layer sees the same combined content.
  const afterOverlay = store.openOverlay({ id: "after-flatten" });
  assert.equal(get(afterOverlay.view, "data.bin"), "b".repeat(50_000));
  assert.equal(get(afterOverlay.view, "keep/one.txt"), "keep one\n");
  assert.equal(get(afterOverlay.view, "op/z.txt"), "op z\n");
  assert.equal(has(afterOverlay.view, "gone.txt"), false);
  assert.equal(has(afterOverlay.view, "op/x.txt"), false);
  store.discardOverlay(afterOverlay);
});

test("flatten refuses a safe-point violation while a view is mounted", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  const overlay = store.openOverlay({ id: "worker" });
  put(overlay.view, "a.txt", "a\n");
  assert.throws(
    () => store.flatten(),
    (error: unknown) => error instanceof SandboxError && error.code === "views_mounted",
    "flatten refuses while an Overlay is open",
  );
  const checkpoint = store.checkpoint(overlay);
  assert.equal(store.integrate(checkpoint).status, "applied");
  const view = store.openReviewView(checkpoint);
  store.discardOverlay(overlay);
  assert.throws(
    () => store.flatten(),
    (error: unknown) => error instanceof SandboxError && error.code === "views_mounted",
    "flatten refuses while a Review view is open",
  );
  store.discardView(view);
  const flat = store.flatten();
  assert.equal(flat.layer.entries, 1);
  assert.equal(get(layerTreePath(store.root, flat.layer.id), "a.txt"), "a\n");
});

// ---------------------------------------------------------------------------
// Usage: numbers and no full copies
// ---------------------------------------------------------------------------

test("usage reports per-Layer and total sizes; a small delta Checkpoint grows usage by the delta, never a copy", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  const big = "x".repeat(200_000);
  seedBase(store, (view) => {
    put(view, "big.bin", big);
    put(view, "small.txt", "small\n");
  });
  const before = store.usage();
  assert.equal(before.layers.length, 1);
  assert.equal(before.stackBytes, big.length + "small\n".length);
  assert.equal(before.checkpointBytes, 0);
  assert.equal(before.totalBytes, before.stackBytes);

  const overlay = store.openOverlay({ id: "worker" });
  const delta = "one small change to the Sandbox\n";
  put(overlay.view, "change.txt", delta);
  const withOverlay = store.usage();
  assert.equal(withOverlay.overlayBytes, delta.length, "the Overlay's upper directory holds exactly the delta");
  assert.equal(withOverlay.stackBytes, before.stackBytes, "working in an Overlay repeats nothing");

  const checkpoint = store.checkpoint(overlay);
  const afterCheckpoint = store.usage();
  assert.equal(checkpoint.bytes, delta.length, "the Checkpoint is the delta only");
  const layerUsage = afterCheckpoint.layers.find((layer) => layer.id === checkpoint.id);
  assert.ok(layerUsage !== undefined);
  assert.equal(layerUsage.bytes, delta.length);
  assert.equal(layerUsage.inStack, false);
  assert.equal(afterCheckpoint.checkpointBytes, delta.length);
  assert.equal(afterCheckpoint.overlayBytes, 0, "the Overlay was reset over its Checkpoint");
  assert.equal(
    afterCheckpoint.totalBytes - before.totalBytes,
    delta.length,
    `usage grew by the delta (${afterCheckpoint.totalBytes - before.totalBytes} bytes), never by a Sandbox copy`,
  );
  assert.ok(checkpoint.bytes * 1000 < before.stackBytes, "the Checkpoint is orders of magnitude smaller than the Sandbox");

  assert.equal(store.integrate(checkpoint).status, "applied");
  const afterIntegrate = store.usage();
  assert.equal(afterIntegrate.checkpointBytes, 0);
  assert.equal(afterIntegrate.stackBytes, before.stackBytes + delta.length);
  assert.equal(afterIntegrate.totalBytes, before.totalBytes + delta.length);
  store.discardOverlay(overlay);
  assert.equal(store.usage().totalBytes, afterIntegrate.totalBytes, "discarding the Overlay keeps the integrated Layer");
});

// ---------------------------------------------------------------------------
// Formats: whiteouts, opaque directories and normalisation
// ---------------------------------------------------------------------------

test("Checkpoints are canonical kernel-format delta Layers: whiteout nodes, opaque xattr, no fuse helper names", (t) => {
  if (!requireMechanism(t)) return;
  if (!xattrAvailable()) {
    t.skip(
      "canonical opaque metadata needs an xattr helper (setfattr or python3) on this host; " +
        "the next test covers a host without one",
    );
    return;
  }
  const { store } = newStore(t);
  seedBase(store, (view) => {
    put(view, "modified.txt", "old\n");
    put(view, "deleted.txt", "delete me\n");
    put(view, "untouched.txt", "base only\n");
    put(view, "op/x.txt", "op x\n");
    put(view, "op/y.txt", "op y\n");
  });

  const overlay = store.openOverlay({ id: "worker" });
  put(overlay.view, "modified.txt", "new\n");
  put(overlay.view, "added.txt", "added\n");
  fs.rmSync(path.join(overlay.view, "deleted.txt"));
  put(overlay.view, "temp.txt", "t");
  fs.rmSync(path.join(overlay.view, "temp.txt"));
  put(overlay.view, "newdir/n.txt", "new dir file\n");
  fs.rmSync(path.join(overlay.view, "op"), { recursive: true });
  fs.mkdirSync(path.join(overlay.view, "op"));
  put(overlay.view, "op/z.txt", "z\n");

  // The fuse format is visible on the Overlay's own upper directory...
  assert.equal(
    readXattr(path.join(overlay.upper, "op"), "user.fuseoverlayfs.opaque"),
    "y",
    "fuse-overlayfs marks its opaque directory in fuse format",
  );
  assert.equal(fs.existsSync(path.join(overlay.upper, "op", ".wh..wh..opq")), true);
  const upperWhiteout = fs.lstatSync(path.join(overlay.upper, "deleted.txt"));
  assert.equal(upperWhiteout.isCharacterDevice(), true, "a fuse whiteout node");
  assert.equal(upperWhiteout.rdev, 0, "the fuse whiteout is a character device 0/0");

  const checkpoint = store.checkpoint(overlay);
  const tree = layerTreePath(store.root, checkpoint.id);
  assert.deepEqual(
    checkpoint.changes.map((change) => `${change.kind} ${change.path}`).sort(),
    [
      "A added.txt",
      "A newdir",
      "A newdir/n.txt",
      "A op/z.txt",
      "D deleted.txt",
      "M modified.txt",
      "O op",
    ],
    "changed paths: additions, modification, deletion and an opaque override; the temp file is not reported",
  );
  assert.deepEqual(checkpoint.opaqueDirs, ["op"], "the opaque directory over existing lower content is recorded");
  // Whiteout node preserved in canonical format (char 0/0).
  const whiteout = fs.lstatSync(path.join(tree, "deleted.txt"));
  assert.equal(whiteout.isCharacterDevice(), true);
  assert.equal(whiteout.rdev, 0);
  // Opaque directory normalised to kernel format: xattr only, no helper names.
  assert.equal(readXattr(path.join(tree, "op"), "user.overlay.opaque"), "y");
  assert.equal(readXattr(path.join(tree, "op"), "user.fuseoverlayfs.opaque"), null);
  assert.deepEqual(fs.readdirSync(path.join(tree, "op")), ["z.txt"]);
  assert.equal(listXattrs(path.join(tree, "op")).includes("user.fuseoverlayfs.opaque"), false);
  // A directory fuse marked opaque that does not exist in the lower stack is
  // an ordinary addition: no opaque xattr, no helper names.
  assert.deepEqual(fs.readdirSync(path.join(tree, "newdir")), ["n.txt"]);
  assert.equal(readXattr(path.join(tree, "newdir"), "user.overlay.opaque"), null);
  assert.equal(has(tree, "temp.txt"), false, "an added-then-deleted file leaves nothing behind");
  // The Checkpoint holds the delta only, not the whole Sandbox.
  assert.equal(get(tree, "modified.txt"), "new\n");
  assert.equal(get(tree, "added.txt"), "added\n");
  assert.equal(has(tree, "untouched.txt"), false, "unchanged base files are not in the Checkpoint");
  assert.equal(has(tree, "op/x.txt"), false);
  assert.equal(has(tree, "op/y.txt"), false);

  // Once integrated, a fresh Overlay sees the normalised result.
  assert.equal(store.integrate(checkpoint).status, "applied");
  store.discardOverlay(overlay);
  const view = store.openOverlay({ id: "check" });
  assert.equal(get(view.view, "modified.txt"), "new\n");
  assert.equal(get(view.view, "added.txt"), "added\n");
  assert.equal(has(view.view, "deleted.txt"), false);
  assert.equal(get(view.view, "op/z.txt"), "z\n");
  assert.equal(has(view.view, "op/x.txt"), false);
  assert.equal(has(view.view, "op/y.txt"), false);
  assert.equal(get(view.view, "newdir/n.txt"), "new dir file\n");
  assert.equal(get(view.view, "untouched.txt"), "base only\n");
  store.discardOverlay(view);
});

test("without an xattr helper a Checkpoint of new directories still freezes, and an opaque override fails clearly", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  seedBase(store, (view) => {
    put(view, "root.txt", "root\n");
    put(view, "d/existing.txt", "existing\n");
  });

  const previous = process.env.PAT_A_MAT_XATTR_HELPER;
  process.env.PAT_A_MAT_XATTR_HELPER = "none";
  resetXattrHelper();
  t.after(() => {
    if (previous === undefined) delete process.env.PAT_A_MAT_XATTR_HELPER;
    else process.env.PAT_A_MAT_XATTR_HELPER = previous;
    resetXattrHelper();
  });

  // A new directory hides no lower content, so it needs no xattr: it freezes
  // and integrates on a host without a helper.
  const fineOverlay = store.openOverlay({ id: "no-helper-fine" });
  put(fineOverlay.view, "fresh/dir/file.txt", "new\n");
  const fine = store.checkpoint(fineOverlay, { key: "fine" });
  assert.equal(fine.opaqueDirs.length, 0, "a new directory hides nothing, so it needs no xattr");
  assert.deepEqual(fine.changes.map((change) => change.kind).sort(), ["A", "A", "A"]);
  assert.equal(fs.existsSync(layerTreePath(store.root, fine.id)), true);
  assert.equal(store.integrate(fine).status, "applied");
  store.discardOverlay(fineOverlay);

  // A directory that exists in the lower stack and is replaced opaquely does
  // need user.overlay.opaque=y: without a helper it fails with a clear error,
  // and the Overlay is left untouched.
  const blockedOverlay = store.openOverlay({ id: "no-helper-blocked" });
  fs.rmSync(path.join(blockedOverlay.view, "d"), { recursive: true });
  fs.mkdirSync(path.join(blockedOverlay.view, "d"));
  put(blockedOverlay.view, "d/new.txt", "new\n");
  assert.throws(
    () => store.checkpoint(blockedOverlay, { key: "blocked" }),
    (error: unknown) =>
      error instanceof SandboxError && error.code === "xattr_unavailable" && /user\.overlay\.opaque=y/.test(error.message),
  );
  // The Overlay was not reset and no Layer was recorded.
  assert.equal(has(blockedOverlay.view, "d/new.txt"), true, "the Overlay keeps its pending delta");
  assert.equal(store.getLayer(blockedOverlay.checkpoints[0] ?? ""), null);
  store.discardOverlay(blockedOverlay);
});

// ---------------------------------------------------------------------------
// Real Containers on Review views, Notes and the flattened Sandbox
// ---------------------------------------------------------------------------

test("a reviewer Container gets a fresh Review view each round, its Notes at /notes, and the flattened Sandbox afterwards", async (t) => {
  if (!requireMechanism(t) || !requirePodman(t)) return;
  const envHome = tempRoot(t, "pat-a-mat-store-env-");
  const runtime = new PodmanRuntime({});
  const image = await runtime.ensureEnvironment(envHome);
  const { dir, store } = newStore(t);
  seedBase(store, (view) => {
    put(view, "result.txt", "worker result\n");
    put(view, "keep/one.txt", "keep one\n");
    put(view, "op/x.txt", "op x\n");
  });

  const worker: Overlay = store.openOverlay({ id: "worker" });
  put(worker.view, "result.txt", "worker result, revised\n");
  fs.rmSync(path.join(worker.view, "keep/one.txt"));
  const checkpoint = store.checkpoint(worker);
  assert.deepEqual(
    checkpoint.changes.map((change) => `${change.kind} ${change.path}`).sort(),
    ["D keep/one.txt", "M result.txt"],
  );

  const created: Container[] = [];
  const start = (slot: string, view: string, notes?: string): Container => {
    const container = runtime.create(containerSpec("ses_seam2_review", slot, image.tag, view, dir, notes));
    created.push(container);
    return container;
  };
  t.after(async () => {
    for (const container of created) await container.remove().catch(() => {});
  });

  const round1 = store.openReviewView(checkpoint, { notes: "reviewer" });
  const reviewer1 = start("reviewer", round1.view, round1.notes as string);
  const seen = await reviewer1.exec([
    "bash",
    "-c",
    "cat /sandbox/result.txt; if [ -e /sandbox/keep/one.txt ]; then echo kept; else echo deleted; fi; cat /sandbox/op/x.txt",
  ]);
  assert.equal(seen.stdout.toString("utf8"), "worker result, revised\ndeleted\nop x\n");
  const tamper = await reviewer1.exec([
    "bash",
    "-c",
    "echo tampered > /sandbox/result.txt && echo scratch > /sandbox/scratch.txt && cat /sandbox/result.txt && echo kept-again > /sandbox/keep/one.txt && echo note > /notes/check.txt && cat /notes/check.txt && echo reviewed",
  ]);
  assert.equal(tamper.exitCode, 0, tamper.stderr);
  assert.equal(tamper.stdout.toString("utf8"), "tampered\nnote\nreviewed\n");
  await reviewer1.remove();

  // Discarding the Review view removes its upper directory; a fresh view over
  // the same Checkpoint and the same Notes sees none of the tampering.
  store.discardView(round1);
  const round2 = store.openReviewView(checkpoint, { notes: "reviewer" });
  const reviewer2 = start("reviewer", round2.view, round2.notes as string);
  const again = await reviewer2.exec([
    "bash",
    "-c",
    "cat /sandbox/result.txt; if [ -e /sandbox/scratch.txt ]; then echo leaked; else echo no-scratch; fi; if [ -e /sandbox/keep/one.txt ]; then echo kept; else echo deleted; fi; cat /notes/check.txt",
  ]);
  assert.equal(again.stdout.toString("utf8"), "worker result, revised\nno-scratch\ndeleted\nnote\n");

  // The worker's Container has no Notes mount at all.
  const workerContainer = start("worker", worker.view);
  const noNotes = await workerContainer.exec([
    "bash",
    "-c",
    "if [ -e /notes/check.txt ]; then echo leak; else echo no-notes; fi; if [ -d /notes ]; then echo mounted; else echo absent; fi",
  ]);
  assert.equal(noNotes.stdout.toString("utf8"), "no-notes\nabsent\n", "the worker Container has no /notes mount");
  await workerContainer.remove();
  await reviewer2.remove();
  store.discardView(round2);

  // Accept: Notes are deleted, the Checkpoint is integrated, the stack is
  // flattened and a fresh Container sees the final content.
  store.deleteNotes("reviewer");
  assert.equal(fs.existsSync(path.join(store.root, "notes", "reviewer")), false);
  assert.equal(store.integrate(checkpoint).status, "applied");
  store.discardOverlay(worker);
  const flattened = store.flatten();
  const finalView = store.openOverlay({ id: "final-view" });
  const finalContainer = start("final", finalView.view);
  const final = await finalContainer.exec([
    "bash",
    "-c",
    "cat /sandbox/result.txt; if [ -e /sandbox/keep/one.txt ]; then echo kept; else echo deleted; fi; if [ -e /sandbox/scratch.txt ]; then echo tampered; else echo clean; fi; cat /sandbox/op/x.txt",
  ]);
  assert.equal(final.stdout.toString("utf8"), "worker result, revised\ndeleted\nclean\nop x\n");
  await finalContainer.remove();
  store.discardOverlay(finalView);
  assert.equal(flattened.layer.entries, 4, "the flattened Layer holds result.txt, keep/, op/ and op/x.txt");
  assert.equal(fs.existsSync(layerTreePath(store.root, flattened.layer.id)), true);
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

test("export writes a deterministic tar of the current Sandbox stack", (t) => {
  if (!requireMechanism(t)) return;
  const { store } = newStore(t);
  const overlay = store.openOverlay({ id: "worker" });
  put(overlay.view, "notes.txt", "hello world\n");
  put(overlay.view, "docs/plan.md", "line one\nline two\n");
  put(overlay.view, `docs/long-${"n".repeat(110)}.txt`, "long name\n");
  fs.symlinkSync("notes.txt", path.join(overlay.view, "link.txt"));
  const checkpoint = store.checkpoint(overlay);
  assert.equal(store.integrate(checkpoint).status, "applied");
  store.discardOverlay(overlay);
  // A deleted file is not in the export.
  const deleter = branch(store, "delete-notes", (view) => fs.rmSync(path.join(view, "notes.txt")));
  assert.equal(store.integrate(deleter).status, "applied");

  const first = store.export();
  const second = store.export();
  assert.equal(first.format, "tar");
  assert.equal(first.sha256, second.sha256, "the same content exports to the same bytes");
  assert.ok(first.bytes > 0);
  assert.equal(fs.existsSync(first.file), true);
  const names = tarNames(first.file);
  assert.equal(names.includes("notes.txt"), false, "a deleted file is not exported");
  assert.equal(names.includes("docs/"), true);
  assert.equal(names.includes("docs/plan.md"), true);
  assert.equal(names.includes("link.txt"), true);
  assert.ok(
    names.some((name) => name.endsWith(".txt") && name.includes("nnnn")),
    "a long name is carried (its ustar stub and a PAX header)",
  );
  assert.equal(names.length, first.entries, "every entry of the export is named once");
  assert.ok(store.usage().exportsBytes >= first.bytes, "exported archives are counted in usage");

  // Adding a file changes the export.
  const more = branch(store, "add-later", (view) => put(view, "later.txt", "later\n"));
  assert.equal(store.integrate(more).status, "applied");
  const third = store.export();
  assert.notEqual(third.sha256, first.sha256);
  assert.equal(tarNames(third.file).includes("later.txt"), true);
});

// ---------------------------------------------------------------------------
// Git hazard scan
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

test("scanGitHazards reports uncommitted changes, unpushed commits, local-only branches and stashes in every repo", (t) => {
  if (!requireMechanism(t)) return;
  if (spawnSync("git", ["--version"]).status !== 0) {
    t.skip("git is unavailable on this host");
    return;
  }
  const fixtures = tempRoot(t, "pat-a-mat-store-git-");
  const { store } = newStore(t);

  // Repo A: a pushed base, then an unpushed commit on a local-only branch, a
  // stash and an uncommitted change.
  const repoA = path.join(fixtures, "repo-a");
  fs.mkdirSync(repoA);
  git(repoA, ["init", "-q", "-b", "main"]);
  git(repoA, ["config", "user.email", "test@example.invalid"]);
  git(repoA, ["config", "user.name", "store test"]);
  fs.writeFileSync(path.join(repoA, "README.md"), "one\n");
  git(repoA, ["add", "README.md"]);
  git(repoA, ["commit", "-qm", "one"]);
  const remote = path.join(fixtures, "remote-a.git");
  git(fixtures, ["init", "-q", "--bare", remote]);
  git(repoA, ["remote", "add", "origin", remote]);
  git(repoA, ["push", "-q", "-u", "origin", "main"]);
  git(repoA, ["checkout", "-q", "-b", "local-only"]);
  fs.writeFileSync(path.join(repoA, "local.txt"), "local work\n");
  git(repoA, ["add", "local.txt"]);
  git(repoA, ["commit", "-qm", "local only commit"]);
  const localCommit = git(repoA, ["rev-parse", "HEAD"]).trim();
  fs.writeFileSync(path.join(repoA, "README.md"), "two\n");
  git(repoA, ["stash", "push", "-q", "-m", "work in progress", "--", "README.md"]);
  fs.writeFileSync(path.join(repoA, "README.md"), "uncommitted\n");

  // Repo B: no remote at all; one commit, one branch, one untracked file.
  const repoB = path.join(fixtures, "repo-b");
  fs.mkdirSync(repoB);
  git(repoB, ["init", "-q", "-b", "main"]);
  git(repoB, ["config", "user.email", "test@example.invalid"]);
  git(repoB, ["config", "user.name", "store test"]);
  fs.writeFileSync(path.join(repoB, "b.txt"), "b\n");
  git(repoB, ["add", "b.txt"]);
  git(repoB, ["commit", "-qm", "b one"]);
  const bCommit = git(repoB, ["rev-parse", "HEAD"]).trim();
  fs.writeFileSync(path.join(repoB, "untracked.txt"), "untracked\n");

  const overlay = store.openOverlay({ id: "with-repos" });
  fs.cpSync(repoA, path.join(overlay.view, "repo-a"), { recursive: true });
  fs.cpSync(repoB, path.join(overlay.view, "repo-b"), { recursive: true });
  const checkpoint = store.checkpoint(overlay);
  assert.equal(store.integrate(checkpoint).status, "applied");
  store.discardOverlay(overlay);

  const report = store.scanGitHazards();
  assert.equal(report.hasHazards, true);
  assert.deepEqual(
    report.repos.map((repo) => repo.path),
    ["repo-a", "repo-b"],
    "every repository is found, sorted",
  );
  const a = report.repos[0];
  assert.ok(a !== undefined);
  assert.equal(a.hasHazards, true);
  assert.deepEqual(a.uncommitted, [" M README.md"]);
  assert.deepEqual(a.localOnlyBranches, ["local-only"]);
  assert.deepEqual(a.unpushedCommits, [localCommit]);
  assert.equal(a.stashes.length, 1, "one stash is reported");
  assert.match(a.stashes[0] as string, /stash@\{0\}/);

  const b = report.repos[1];
  assert.ok(b !== undefined);
  assert.equal(b.hasHazards, true);
  assert.deepEqual(b.uncommitted, ["?? untracked.txt"]);
  assert.deepEqual(b.unpushedCommits, [bCommit]);
  assert.deepEqual(b.localOnlyBranches, ["main"], "a branch with no remote is local-only");

  // Scanning changed nothing in the Sandbox: the stack and the Checkpoint are
  // exactly as they were (git ran against a throw-away view).
  assert.equal(store.verifyLayer(checkpoint.id).ok, true);
  assert.equal(store.stack().length, 2);
  assert.equal(store.usage().viewBytes, 0, "the scan's temporary Review view was discarded");

  // A Sandbox without repositories has no hazards.
  const emptyRoot = path.join(tempRoot(t, "pat-a-mat-store-empty-"), "sandbox");
  const empty = createSandbox({ root: emptyRoot });
  assert.deepEqual(empty.scanGitHazards(), { repos: [], hasHazards: false });
});

// ---------------------------------------------------------------------------
// Archive
// ---------------------------------------------------------------------------

test("archive removes Layers, Overlays, views and Notes, keeps a record, and leaves transcripts outside the store alone", (t) => {
  if (!requireMechanism(t)) return;
  const sessionDir = tempRoot(t, "pat-a-mat-store-archive-");
  const root = path.join(sessionDir, "sandbox");
  const transcript = path.join(sessionDir, "agents", "worker", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '{"seq":1}\n');

  const store = createSandbox({ root });
  const overlay = store.openOverlay({ id: "worker" });
  put(overlay.view, "result.txt", "result\n");
  const checkpoint = store.checkpoint(overlay);
  store.integrate(checkpoint);
  store.discardOverlay(overlay);
  const notes = store.openNotes("reviewer");
  put(notes, "note.txt", "a note\n");
  assert.ok(store.usage().totalBytes > 0);

  const archived = store.archive();
  assert.equal(archived.alreadyArchived, false);
  assert.ok(archived.layersRemoved.length >= 2);
  assert.ok(archived.bytesFreed > 0);
  assert.ok(archived.kept.includes("transcripts"));
  assert.equal(store.stack().length, 0);
  assert.deepEqual(store.usage().layers, []);
  assert.equal(store.usage().totalBytes, 0);
  assert.equal(fs.existsSync(path.join(root, "layers")), false, "the Layer trees are gone");
  assert.equal(fs.existsSync(path.join(root, "overlays")), false);
  assert.equal(fs.existsSync(path.join(root, "views")), false);
  assert.equal(fs.existsSync(path.join(root, "notes")), false);
  assert.equal(fs.existsSync(transcript), true, "the transcript outside the store is untouched");
  assert.equal(fs.readFileSync(transcript, "utf8"), '{"seq":1}\n');
  assert.equal(fs.existsSync(path.join(root, "store.json")), true, "the store keeps its record");

  const again = store.archive();
  assert.equal(again.alreadyArchived, true);
  assert.equal(again.archivedAt, archived.archivedAt);

  // The reopened store is archived too: no Layers, nothing to export or flatten.
  const reopened = openSandbox({ root });
  assert.equal(reopened.stack().length, 0);
  assert.throws(
    () => reopened.flatten(),
    (error: unknown) => error instanceof SandboxError && error.code === "invalid_argument",
  );
  assert.throws(
    () => reopened.export(),
    (error: unknown) => error instanceof SandboxError && error.code === "invalid_argument",
  );
  assert.equal(reopened.archive().alreadyArchived, true);
});
