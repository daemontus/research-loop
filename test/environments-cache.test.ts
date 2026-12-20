/**
 * Cache paths (ticket 08): an Environment's declared build-output directories
 * are per-Agent cache Overlays over a shared cache for the Session. What an
 * Agent writes there is its own while it runs, is invisible to the other
 * Agents and to the Sandbox, and never becomes part of a Layer, a Checkpoint,
 * the flattened Sandbox or the export.
 *
 * The tests here are, in order:
 *
 * 1. seam 2 — the cache overlays themselves: the Session's shared cache is the
 *    Overlay's lower layer, each Agent's upper is its own, and discarding an
 *    Agent removes its upper, work and view directories;
 * 2. seam 2 — the Sandbox store's derived paths: a Cache path's mount point
 *    inside the Sandbox view is not a change, is not in a Checkpoint and is
 *    not in the flattened Layer or the export;
 * 3. seam 1 — a real Session: the worker writes into two Cache paths (one of
 *    them nested), sees its own writes on a later call, the reviewer sees an
 *    empty cache, and the finished Sandbox holds none of it;
 * 4. seam 1 — an aborted Session leaves no cache directory behind;
 * 5. seam 1 — a crash with a cache view mounted: the restart cleans the
 *    orphaned mount, its `fuse-overlayfs` process and the Agent's upper, work
 *    and view directories, and the Session carries on.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionCaches, sessionCachesRoot } from "../src/sessions/caches.ts";
import { createSandbox, layerTreePath, storeFilePath } from "../src/sandbox/store.ts";
import { listMounts } from "../src/sandbox/fuse.ts";
import {
  getJson,
  postJson,
  removeTestHome,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import {
  flattenedEntries,
  flattenedHas,
  fuseMountsUnder,
  readFlattenedFile,
  workerOverlayView,
} from "./helpers/sandbox.ts";
import {
  sessionOf,
  settle,
  textOf,
  toolResults,
  transcriptOf,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Is a process matching `pattern` running (the bracket trick keeps pgrep from matching itself)? */
function processRunning(pattern: string): boolean {
  try {
    execFileSync("pgrep", ["-f", pattern], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The entries of a tar file, as `tar -tf` prints them (names only, no metadata). */
function tarEntries(file: string): string[] {
  const listed = spawnSync("tar", ["-tf", file], { encoding: "utf8" });
  assert.equal(listed.status, 0, `tar -tf ${file}: ${listed.stderr}`);
  return listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

test("cache overlays: the shared cache is the lower layer and each Agent has its own", (t) => {
  const home = tempDir(t, "pat-a-mat-cache-overlay-");
  const caches = new SessionCaches({
    home,
    sessionId: "ses_cachetest",
    cachePaths: ["/sandbox/target", "/sandbox/.cargo/registry"],
  });

  // A file the Session already has in its shared cache is visible to an Agent…
  fs.mkdirSync(caches.sharedDir(0), { recursive: true });
  fs.writeFileSync(path.join(caches.sharedDir(0), "shared.bin"), "from the shared cache\n");

  const worker = caches.openAgent("worker");
  assert.equal(worker.mounts.length, 2);
  assert.deepEqual(
    worker.mounts.map((mount) => [mount.container, mount.path]),
    [
      ["/sandbox/target", "target"],
      ["/sandbox/.cargo/registry", ".cargo/registry"],
    ],
  );
  const workerView = worker.mounts[0]?.host as string;
  assert.equal(fs.readFileSync(path.join(workerView, "shared.bin"), "utf8"), "from the shared cache\n");

  // …and what it writes is its own: it is in the Agent's upper directory, not
  // in the shared cache.
  fs.writeFileSync(path.join(workerView, "out.txt"), "worker build output\n");
  assert.equal(fs.readFileSync(path.join(workerView, "out.txt"), "utf8"), "worker build output\n");
  assert.equal(fs.existsSync(path.join(caches.sharedDir(0), "out.txt")), false);
  assert.equal(fs.readFileSync(path.join(caches.agentDir("worker", 0), "upper", "out.txt"), "utf8"), "worker build output\n");
  assert.notEqual(path.resolve(workerView).startsWith(path.resolve(sessionCachesRoot(home, "ses_cachetest"))), false);

  // A second Agent gets its own upper over the same shared cache: it sees the
  // shared file and none of the worker's writes.
  const reviewer = caches.openAgent("reviewer");
  const reviewerView = reviewer.mounts[0]?.host as string;
  assert.equal(fs.readFileSync(path.join(reviewerView, "shared.bin"), "utf8"), "from the shared cache\n");
  assert.equal(fs.existsSync(path.join(reviewerView, "out.txt")), false);
  fs.writeFileSync(path.join(reviewerView, "review.txt"), "reviewer scratch\n");
  assert.equal(fs.existsSync(path.join(workerView, "review.txt")), false, "the worker does not see the reviewer's writes");

  // Discarding an Agent unmounts its views and removes its directories — the
  // other Agent's are untouched.
  caches.discardAgent("worker");
  assert.equal(fs.existsSync(path.join(sessionCachesRoot(home, "ses_cachetest"), "agents", "worker")), false);
  assert.deepEqual(
    listMounts()
      .filter((mount) => mount.mountPoint.includes("ses_cachetest"))
      .map((mount) => path.relative(sessionCachesRoot(home, "ses_cachetest"), mount.mountPoint)),
    ["agents/reviewer/c0/view", "agents/reviewer/c1/view"],
    "only the reviewer's cache mounts are left",
  );
  assert.equal(fs.existsSync(caches.sharedDir(0)), true, "the Session's shared cache stays");

  caches.discardAgent("reviewer");
  assert.deepEqual(
    listMounts().filter((mount) => mount.mountPoint.includes("ses_cachetest")),
    [],
    "no cache mount is left",
  );

  // Removing the Session's caches takes everything.
  caches.removeAll();
  assert.equal(fs.existsSync(sessionCachesRoot(home, "ses_cachetest")), false);
});

test("the Sandbox store leaves Cache paths out of its changes, Checkpoints, flatten and export", (t) => {
  const dir = tempDir(t, "pat-a-mat-cache-store-");
  const root = path.join(dir, "sandbox");
  const derivedPaths = ["target", ".cargo/registry", "logs"];
  const store = createSandbox({ root }, { derivedPaths });
  const overlay = store.openOverlay({ id: "worker", label: "worker" });

  // What the Factory does before a Container starts: the mount point of each
  // cache view is created inside the Sandbox view (Podman would do the same).
  fs.mkdirSync(path.join(overlay.view, "target"), { recursive: true });
  fs.mkdirSync(path.join(overlay.view, ".cargo", "registry"), { recursive: true });
  fs.mkdirSync(path.join(overlay.view, "logs"), { recursive: true });
  // The Agent's real work lands elsewhere in the view.
  fs.writeFileSync(path.join(overlay.view, "notes.txt"), "hello\n");
  // A file inside a directory that also holds a Cache path is a real change.
  fs.writeFileSync(path.join(overlay.view, ".cargo", "config.toml"), "[build]\n");
  // A Cache path's own content never reaches the Sandbox view (it is a mount),
  // but even a stray file there is not a change of the Sandbox.
  fs.writeFileSync(path.join(overlay.view, "target", "stray.bin"), "not part of the Sandbox\n");

  const checkpoint = store.checkpoint(overlay, { label: "round 1" });
  assert.deepEqual(
    checkpoint.changes.map((change) => `${change.path}:${change.kind}`),
    // `.cargo` holds a real file as well as a Cache path, so the directory
    // itself is a change; `target` and `logs` are nothing but mount points.
    [".cargo:A", ".cargo/config.toml:A", "notes.txt:A"],
    "the Cache paths and their mount points are not changed paths",
  );
  const tree = layerTreePath(root, checkpoint.id);
  assert.equal(fs.existsSync(path.join(tree, "target")), false, "no Cache path in the Checkpoint");
  assert.equal(fs.existsSync(path.join(tree, ".cargo", "registry")), false, "no nested Cache path in the Checkpoint");
  assert.equal(fs.existsSync(path.join(tree, ".cargo", "config.toml")), true, "the real file next to it is there");
  assert.equal(fs.existsSync(path.join(tree, "logs")), false, "no Cache path with nothing but a mount point");
  assert.equal(fs.readFileSync(path.join(tree, "notes.txt"), "utf8"), "hello\n");

  // Integration uses the same predicate, so a Cache path never conflicts.
  const integrated = store.integrate(checkpoint, {
    exclude: (changed) => derivedPaths.some((path) => changed === path || changed.startsWith(`${path}/`)),
  });
  assert.equal(integrated.status, "applied");

  // Flattening leaves them out too.
  store.discardOverlay(overlay);
  const flattened = store.flatten();
  const flatTree = layerTreePath(root, flattened.layer.id);
  assert.equal(fs.existsSync(path.join(flatTree, "target")), false, "no Cache path in the flattened Sandbox");
  assert.equal(fs.existsSync(path.join(flatTree, ".cargo", "registry")), false);
  assert.equal(fs.existsSync(path.join(flatTree, ".cargo", "config.toml")), true);
  assert.equal(fs.readFileSync(path.join(flatTree, "notes.txt"), "utf8"), "hello\n");
  assert.deepEqual(
    flattened.layer.changes.map((change) => change.path).sort(),
    [".cargo", ".cargo/config.toml", "notes.txt"],
  );

  // And so does the export.
  const exported = store.export();
  const entries = tarEntries(exported.file);
  assert.deepEqual(entries, [".cargo/", ".cargo/config.toml", "notes.txt"], "the export holds the work and no Cache path");
  store.close();
});

test("a Session's Cache paths are its Agents' own and never part of the Sandbox", async (t) => {
  const dir = tempDir(t, "pat-a-mat-cache-session-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Building with a cache.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command:
                  "mkdir -p /sandbox/target /sandbox/.cargo/registry && " +
                  "echo cache-out > /sandbox/target/out.txt && " +
                  "echo reg > /sandbox/.cargo/registry/reg.bin && " +
                  "cat /sandbox/target/out.txt && cat /sandbox/.cargo/registry/reg.bin",
              },
            },
          ],
        },
        // A later call sees what the earlier one wrote.
        {
          toolCalls: [
            {
              name: "bash",
              arguments: { command: "echo [$(ls -A /sandbox/target)] [$(ls -A /sandbox/.cargo/registry)]" },
            },
          ],
        },
        { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "built it\n" } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "built it", report: "Built it with a cache." } }] },
        // After the reviewer asked for changes: the worker's Overlay was reset
        // over its Checkpoint and its Container restarted, but its cache is its
        // own and is still there.
        {
          toolCalls: [
            {
              name: "bash",
              arguments: { command: "echo [$(ls -A /sandbox/target)]" },
            },
          ],
        },
        { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "built it, twice\n" } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "built it twice", report: "Fixed it." } }] },
      ],
      reviewer: [
        // The reviewer has its own cache: it sees neither the worker's output
        // nor anything else in the Cache paths.
        {
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: "echo [$(ls -A /sandbox/target)] [$(ls -A /sandbox/.cargo/registry 2>/dev/null)]",
              },
            },
          ],
        },
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        {
          toolCalls: [
            {
              name: "request_result_changes",
              arguments: { feedback: "say it twice", required: ["write notes.txt again"] },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: "echo [$(ls -A /sandbox/target)] [$(ls -A /sandbox/.cargo/registry 2>/dev/null)]",
              },
            },
          ],
        },
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const created = await postJson(`${daemon.url}/api/environments`, daemon.token, {
    id: "cached",
    name: "Cached",
    dockerfile: "FROM debian:stable-slim\nRUN echo cached > /etc/pat-a-mat-environment\n",
    description: "An Environment with Cache paths.",
    cachePaths: ["/sandbox/target", "/sandbox/.cargo/registry"],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const built = await fetch(`${daemon.url}/api/environments/cached/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(built.status, 200);
  await built.text();

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Build it.",
    model: "faux/m1",
    environment: "cached",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  // The worker saw its own cache writes, on the call that made them, on a later
  // call and after the Overlay was reset and its Container restarted.
  const worker = await transcriptOf(daemon, session.id, "worker");
  const bash = toolResults(worker, "bash").map((entry) => textOf(entry));
  assert.equal(bash.length, 3);
  assert.match(bash[0] ?? "", /cache-out/);
  assert.match(bash[0] ?? "", /reg\b/);
  assert.equal(bash[1]?.trim(), "[out.txt] [reg.bin]", "the worker's cache is still there on its next call");
  assert.equal(bash[2]?.trim(), "[out.txt]", "and after its Overlay was reset and its Container restarted");

  // The reviewer's cache is its own: empty of the worker's output, in both rounds.
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  const reviewerBash = toolResults(reviewer, "bash").map((entry) => textOf(entry).trim());
  assert.deepEqual(reviewerBash, ["[] []", "[] []"], "the reviewer sees an empty cache in every round");

  // Nothing the worker wrote into a Cache path is in the Sandbox, its
  // Checkpoints, the flattened Layer or the export.
  const state = JSON.parse(fs.readFileSync(storeFilePath(path.join(daemon.home, "sessions", session.id, "sandbox")), "utf8")) as {
    layers: Record<string, { changes: Array<{ path: string }> }>;
    stack: string[];
  };
  for (const [id, layer] of Object.entries(state.layers)) {
    for (const change of layer.changes) {
      assert.ok(
        !/^(target|\.cargo)(\/|$)/.test(change.path),
        `Layer ${id} holds a Cache path change: ${JSON.stringify(layer.changes)}`,
      );
    }
  }
  assert.equal(readFlattenedFile(daemon.home, session.id, "notes.txt"), "built it, twice\n");
  assert.equal(flattenedHas(daemon.home, session.id, "target"), false, "the Cache path is not in the flattened Sandbox");
  assert.equal(flattenedHas(daemon.home, session.id, ".cargo"), false, "nor its parent directory");

  const exported = await fetch(`${daemon.url}/api/sessions/${session.id}/export`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  assert.equal(exported.status, 200);
  const exportFile = path.join(dir, "export.tar");
  fs.writeFileSync(exportFile, Buffer.from(await exported.arrayBuffer()));
  const entries = tarEntries(exportFile);
  assert.ok(
    entries.every((entry) => !/^(target|\.cargo)(\/|$)/.test(entry)),
    `the export holds a Cache path: ${entries.join(", ")}`,
  );
  assert.ok(entries.includes("notes.txt"));

  // The Agent's cache, and the Session's caches, are gone once it is over.
  assert.equal(fs.existsSync(path.join(daemon.home, "sessions", session.id, "caches")), false);
  assert.deepEqual(fuseMountsUnder(path.join(daemon.home, "sessions", session.id)), []);
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), []);
});

test("an aborted Session leaves no cache directory behind", async (t) => {
  const dir = tempDir(t, "pat-a-mat-cache-abort-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          toolCalls: [
            {
              name: "bash",
              arguments: { command: "mkdir -p /sandbox/target; echo x > /sandbox/target/out.txt; touch /sandbox/at-sleep; sleep 47" },
            },
          ],
        },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "never", report: "never" } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "never" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const created = await postJson(`${daemon.url}/api/environments`, daemon.token, {
    id: "cached",
    name: "Cached",
    dockerfile: "FROM debian:stable-slim\nRUN echo cached > /etc/pat-a-mat-environment\n",
    description: "An Environment with a Cache path.",
    cachePaths: ["/sandbox/target"],
  });
  assert.equal(created.status, 201);
  await (await fetch(`${daemon.url}/api/environments/cached/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: "{}",
  })).text();

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Sleep.",
    model: "faux/m1",
    environment: "cached",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);

  // The cache view is mounted while the Agent runs.
  const cachesRoot = path.join(daemon.home, "sessions", session.id, "caches");
  await waitFor("the worker's cache view to be mounted", async () =>
    fuseMountsUnder(cachesRoot).length > 0 ? true : null,
  );
  await waitFor("the worker's cache to hold its write", async () =>
    fs.existsSync(path.join(cachesRoot, "agents", "worker", "c0", "upper", "out.txt")) ? true : null,
  );

  const aborted = await postJson(`${daemon.url}/api/sessions/${session.id}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  assert.equal(sessionOf(aborted.body).status, "aborted");

  assert.equal(fs.existsSync(cachesRoot), false, "the aborted Session left no cache directory");
  assert.deepEqual(fuseMountsUnder(path.join(daemon.home, "sessions", session.id)), [], "no cache mount is left");
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), []);
});

test("a crash with a cache view mounted cleans it up and the Session resumes", async (t) => {
  const dir = tempDir(t, "pat-a-mat-cache-crash-");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-cache-crash-home-"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: "mkdir -p /sandbox/target; echo x > /sandbox/target/out.txt; touch /sandbox/at-sleep; sleep 47",
              },
            },
          ],
        },
        { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "after the crash\n" } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done after the crash." } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }] }],
    },
  });
  let current: DaemonHandle | null = null;
  t.after(async () => {
    await current?.stop();
    removeTestHome(home);
  });
  const start = async (): Promise<DaemonHandle> => {
    current = await startDaemonProcess({ home, env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
    return current;
  };
  let daemon = await start();

  const created = await postJson(`${daemon.url}/api/environments`, daemon.token, {
    id: "cached",
    name: "Cached",
    dockerfile: "FROM debian:stable-slim\nRUN echo cached > /etc/pat-a-mat-environment\n",
    description: "An Environment with a Cache path.",
    cachePaths: ["/sandbox/target"],
  });
  assert.equal(created.status, 201);
  await (await fetch(`${daemon.url}/api/environments/cached/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: "{}",
  })).text();

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Sleep.",
    model: "faux/m1",
    environment: "cached",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);

  const cachesRoot = path.join(home, "sessions", session.id, "caches");
  const workerCache = path.join(cachesRoot, "agents", "worker", "c0");
  await waitFor("the worker's tool call to start inside the Container", async () =>
    fs.existsSync(path.join(workerOverlayView(home, session.id), "at-sleep")) ? true : null,
  );
  assert.ok(
    fuseMountsUnder(cachesRoot).includes(path.join(workerCache, "view")),
    `the cache view is mounted: ${fuseMountsUnder(cachesRoot).join(", ")}`,
  );
  await waitFor("the worker's cache to hold its write", async () =>
    fs.existsSync(path.join(workerCache, "upper", "out.txt")) ? true : null,
  );

  // The daemon dies with the cache view still mounted.
  await daemon.crash();
  assert.ok(fuseMountsUnder(cachesRoot).length > 0, "the crash left the cache view mounted");

  // The restart sweeps it: the mount, the fuse-overlayfs process, and the
  // Agent's upper, work and view directories; and the Session carries on.
  daemon = await start();
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.equal(fs.existsSync(path.join(cachesRoot, "agents", "worker")), false, "the orphaned cache directory is gone");
  assert.deepEqual(fuseMountsUnder(path.join(home, "sessions", session.id)), [], "no cache mount is left");
  assert.deepEqual(fuseMountsUnder(home), [], "no FUSE mount of this Session is left");
  assert.equal(fs.existsSync(cachesRoot), false, "the Session's caches are gone once it is over");
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), []);
  assert.equal(
    processRunning("fuse-overlayfs.*pat-a-mat-cache-crash-home"),
    false,
    "no fuse-overlayfs process of the crashed Session is left",
  );
  assert.equal(readFlattenedFile(home, session.id, "notes.txt"), "after the crash\n");
  assert.deepEqual(
    flattenedEntries(home, session.id).sort(),
    ["at-sleep", "notes.txt"],
    "the Sandbox holds the work and no Cache path",
  );
  await settle(100);
});
