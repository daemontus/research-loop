/**
 * Seam 1: the Sandbox sources, the Import roots setting and the export
 * download through the daemon API, with real rootless Podman Containers and
 * scripted faux turns.
 *
 * - `PUT /api/settings` stores the Import roots (and refuses a relative,
 *   missing, non-directory or duplicate root), and a change applies to the
 *   next launch without restarting the daemon;
 * - a `host-path` source inside an Import root reaches the worker's Container,
 *   and one outside (or via `..` or a symlink) is `400 import_root_denied`
 *   with no Session created;
 * - a `clone` source clones a local repository into the Sandbox;
 * - an uploaded archive becomes the bottom Layer of a new Sandbox, and the
 *   upload is consumed;
 * - a Session's Sandbox exports as a tar download: deterministic, holding the
 *   Sandbox's content and nothing else, and importing that archive into a new
 *   Session gives identical content (the round trip).
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { manifestOf } from "../src/sandbox/format.ts";
import { DEFAULT_DISK_GUARD_FREE_BYTES, DEFAULT_IDLE_GRACE_SECONDS } from "../src/schema.ts";
import { DEFAULT_SMTP_SETTINGS } from "../src/settings.ts";
import { openSandbox, sandboxStoreRoot } from "../src/sandbox/store.ts";
import { ARCHIVE_LIMITS, extractTarFile, writeTarFile } from "../src/sandbox/tar.ts";
import {
  getBytes,
  getJson,
  postBytes,
  postJson,
  putJson,
  sendMethod,
  startDaemonProcess,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { flattenedTree, sandboxRoot } from "./helpers/sandbox.ts";
import { sessionOf, waitForStatus, writeScript } from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Write a file (and its parents) under `base`. */
function put(base: string, relative: string, content: string | Buffer, mode?: number): void {
  const target = path.join(base, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  if (mode !== undefined) fs.chmodSync(target, mode);
}

/** The script every Session of these tests runs: write a file, submit, accept. */
function basicScript(dir: string): string {
  return writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Adding the result.",
          toolCalls: [
            { name: "write_file", arguments: { path: "out/result.txt", content: "the worker wrote this\n" } },
          ],
        },
        {
          text: "Submitting.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "wrote out/result.txt",
                report: "Wrote out/result.txt in /sandbox.",
                artifacts: ["out/result.txt"],
              },
            },
          ],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "out/result.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "out/result.txt is right", verification: ["read out/result.txt"] } }] },
      ],
    },
  });
}

async function launch(daemon: DaemonHandle, body: unknown): Promise<{ status: number; body: unknown }> {
  const result = await postJson(`${daemon.url}/api/sessions`, daemon.token, body);
  return { status: result.status, body: result.body };
}

/** Error code of a failed API response. */
function codeOf(body: unknown): string {
  return (body as { error?: { code?: string } }).error?.code ?? "";
}

/** Every path in a Layer tree, sorted: `rel<TAB>kind<TAB>mode`, for readable assertions. */
function listing(tree: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const st = fs.lstatSync(abs);
      const kind = st.isDirectory() ? "dir" : st.isSymbolicLink() ? "symlink" : "file";
      out.push(`${rel}\t${kind}\t${(st.mode & 0o777).toString(8)}`);
      if (st.isDirectory()) walk(abs, rel);
    }
  };
  walk(tree, "");
  return out;
}

// ---------------------------------------------------------------------------
// Import roots in settings, and the host-path source
// ---------------------------------------------------------------------------

test("Import roots are settings, and a host-path source inside one reaches the worker's Container", async (t) => {
  const dir = tempDir(t, "pat-a-mat-sources-");
  const roots = path.join(dir, "roots");
  const project = path.join(roots, "project");
  put(project, "seed.txt", "hello from the host\n");
  put(project, "bin/tool.sh", "#!/bin/sh\necho tool\n", 0o755);
  const outside = path.join(dir, "outside");
  put(outside, "secret.txt", "outside the roots\n");
  fs.symlinkSync(outside, path.join(roots, "escape"));

  const script = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Reading the imported seed file.",
          toolCalls: [{ name: "read_file", arguments: { path: "seed.txt" } }],
        },
        {
          text: "Submitting.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "read seed.txt", report: "seed.txt was already in /sandbox.", artifacts: [] },
            },
          ],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine", verification: [] } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
  t.after(() => daemon.stop());

  // No Import root is configured to begin with.
  const initial = await getJson(`${daemon.url}/api/settings`, daemon.token);
  assert.equal(initial.status, 200);
  // The Settings shape grew in ticket 12 (the idle grace period), in ticket 14
  // (the disk guard's free-space threshold) and in ticket 15 (the notification
  // email settings): the defaults are reported.
  assert.deepEqual(initial.body, {
    importRoots: [],
    idleGraceSeconds: DEFAULT_IDLE_GRACE_SECONDS,
    diskGuardFreeBytes: DEFAULT_DISK_GUARD_FREE_BYTES,
    smtp: DEFAULT_SMTP_SETTINGS,
  });
  const launchBody = {
    prompt: "Read seed.txt.",
    model: "faux/m1",
    autoApproveFinal: true,
    source: { kind: "host-path", path: project },
  };
  const before = await launch(daemon, launchBody);
  assert.equal(before.status, 400, "no Import root means no host-path import");
  assert.equal(codeOf(before.body), "import_root_denied");
  assert.equal(((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as { sessions: unknown[] }).sessions.length, 0);

  // A bad Import root is refused and nothing is stored.
  for (const bad of [
    ["relative/dir"],
    [path.join(dir, "does-not-exist")],
    [path.join(project, "seed.txt")],
    [roots, roots],
    [""],
  ]) {
    const refused = await putJson(`${daemon.url}/api/settings`, daemon.token, { importRoots: bad });
    assert.equal(refused.status, 400, `importRoots ${JSON.stringify(bad)} is refused`);
    assert.equal(codeOf(refused.body), "invalid_import_root");
    assert.deepEqual((await getJson(`${daemon.url}/api/settings`, daemon.token)).body, {
      importRoots: [],
      idleGraceSeconds: DEFAULT_IDLE_GRACE_SECONDS,
      diskGuardFreeBytes: DEFAULT_DISK_GUARD_FREE_BYTES,
      smtp: DEFAULT_SMTP_SETTINGS,
    });
  }

  // The Operator saves the Import root; the stored value is its real path.
  const saved = await putJson(`${daemon.url}/api/settings`, daemon.token, { importRoots: [roots] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body, {
    importRoots: [fs.realpathSync(roots)],
    idleGraceSeconds: DEFAULT_IDLE_GRACE_SECONDS,
    diskGuardFreeBytes: DEFAULT_DISK_GUARD_FREE_BYTES,
    smtp: DEFAULT_SMTP_SETTINGS,
  });
  assert.deepEqual((await getJson(`${daemon.url}/api/settings`, daemon.token)).body, {
    importRoots: [fs.realpathSync(roots)],
    idleGraceSeconds: DEFAULT_IDLE_GRACE_SECONDS,
    diskGuardFreeBytes: DEFAULT_DISK_GUARD_FREE_BYTES,
    smtp: DEFAULT_SMTP_SETTINGS,
  });
  assert.equal((await sendMethod(`${daemon.url}/api/settings`, daemon.token, "DELETE")).status, 405);

  // Paths outside the Import roots are refused: a sibling directory, a
  // parent-relative path, and a symlink inside the root that points outside.
  for (const bad of [
    outside,
    `${project}/../outside`,
    path.join(roots, "escape"),
    path.join(roots, "escape", "secret.txt"),
    path.join(dir, "roots-sibling"),
  ]) {
    const refused = await launch(daemon, { ...launchBody, source: { kind: "host-path", path: bad } });
    assert.equal(refused.status, 400, `${bad} is refused`);
    assert.equal(codeOf(refused.body), "import_root_denied", JSON.stringify(refused.body));
  }
  assert.equal(((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as { sessions: unknown[] }).sessions.length, 0);

  // A path inside the root launches, without a daemon restart.
  const created = await launch(daemon, launchBody);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const session = sessionOf(created.body);
  // The base Layer holds the imported tree, filled before the Session ran.
  const tree = path.join(sandboxRoot(daemon.home, session.id), "layers", "L0001", "tree");
  assert.equal(fs.readFileSync(path.join(tree, "seed.txt"), "utf8"), "hello from the host\n");
  assert.equal(fs.lstatSync(path.join(tree, "bin", "tool.sh")).mode & 0o111, 0o111, "the exec bit came along");

  const done = await waitForStatus(daemon, session.id, ["completed"], 90_000);
  assert.equal(done.status, "completed");
  // The worker read the imported file inside its Container.
  const page = await getJson(
    `${daemon.url}/api/sessions/${session.id}/agents/worker/transcript?after=0&limit=100`,
    daemon.token,
  );
  assert.equal(page.status, 200);
  assert.match(JSON.stringify(page.body), /hello from the host/, "the imported file was in the Container's /sandbox");
});

// ---------------------------------------------------------------------------
// clone source
// ---------------------------------------------------------------------------

test("a clone source clones a local repository into the Sandbox, on the branch asked for", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) {
    t.skip("git is unavailable on this host");
    return;
  }
  const dir = tempDir(t, "pat-a-mat-sources-");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = (cwd: string, args: string[]): string => {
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
  };
  git(repo, ["init", "--quiet"]);
  git(repo, ["config", "user.email", "tester@example.invalid"]);
  git(repo, ["config", "user.name", "Tester"]);
  put(repo, "README.md", "a repository to clone\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", "first"]);
  const defaultBranch = git(repo, ["branch", "--show-current"]).trim();
  git(repo, ["checkout", "--quiet", "-b", "feature"]);
  put(repo, "feature.txt", "the feature branch\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", "feature"]);

  const script = basicScript(dir);
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
  t.after(() => daemon.stop());

  const created = await launch(daemon, {
    prompt: "Work on the cloned repository.",
    model: "faux/m1",
    autoApproveFinal: true,
    source: { kind: "clone", url: repo, branch: "feature" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const session = sessionOf(created.body);
  const tree = path.join(sandboxRoot(daemon.home, session.id), "layers", "L0001", "tree");
  assert.equal(fs.readFileSync(path.join(tree, "README.md"), "utf8"), "a repository to clone\n");
  assert.equal(fs.readFileSync(path.join(tree, "feature.txt"), "utf8"), "the feature branch\n");
  assert.equal(fs.existsSync(path.join(tree, ".git", "HEAD")), true, "the Sandbox is a real git repository");
  assert.equal(git(tree, ["branch", "--show-current"]).trim(), "feature");
  assert.equal(git(tree, ["status", "--porcelain"]).trim(), "");

  // A clone that cannot work fails the launch request and leaves no Session.
  const failed = await launch(daemon, {
    prompt: "Bad clone.",
    model: "faux/m1",
    source: { kind: "clone", url: repo, branch: "no-such-branch" },
  });
  assert.equal(failed.status, 400);
  assert.equal(codeOf(failed.body), "invalid_source");
  const failedUrl = await launch(daemon, {
    prompt: "Bad clone.",
    model: "faux/m1",
    source: { kind: "clone", url: path.join(dir, "missing-repo") },
  });
  assert.equal(failedUrl.status, 400);
  assert.equal(codeOf(failedUrl.body), "invalid_source");
  const sessions = (await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as { sessions: Array<{ id: string }> };
  assert.deepEqual(
    sessions.sessions.map((entry) => entry.id),
    [session.id],
    "a refused source leaves no Session behind",
  );

  // The cloned Sandbox runs its Session to completion.
  const done = await waitForStatus(daemon, session.id, ["completed"], 90_000);
  assert.equal(done.status, "completed");
  assert.equal(
    fs.readFileSync(path.join(flattenedTree(daemon.home, session.id), "out", "result.txt"), "utf8"),
    "the worker wrote this\n",
  );
  assert.equal(defaultBranch.length > 0, true);
});

// ---------------------------------------------------------------------------
// uploaded archive, export download, and the round trip
// ---------------------------------------------------------------------------

test("an uploaded archive seeds a Sandbox, and a Session's export round-trips through a new Session", async (t) => {
  const dir = tempDir(t, "pat-a-mat-sources-");
  const script = basicScript(dir);
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
  t.after(() => daemon.stop());

  // What the archive holds: nested directories, an executable, a symlink, a
  // binary file with NUL bytes and a long name.
  const content = path.join(dir, "content");
  fs.mkdirSync(content, { recursive: true });
  put(content, "notes.txt", "hello from the uploaded archive\n");
  put(content, "bin/run.sh", "#!/bin/sh\necho run\n", 0o755);
  put(content, "docs/deep/nested/plan.md", "line one\nline two\n");
  put(content, "data/blob.bin", Buffer.from([0, 1, 2, 250, 255, 10]));
  put(content, `docs/long-${"n".repeat(120)}.txt`, "a long name\n");
  put(content, "private.txt", "mode 600\n", 0o600);
  fs.symlinkSync("../notes.txt", path.join(content, "docs", "link.txt"));
  fs.mkdirSync(path.join(content, "empty"), { recursive: true });
  const archive = path.join(dir, "content.tar");
  writeTarFile(content, archive);

  // Upload the archive.
  const uploaded = await postBytes(`${daemon.url}/api/uploads?name=content.tar`, daemon.token, fs.readFileSync(archive));
  assert.equal(uploaded.status, 201, uploaded.body.toString("utf8"));
  const upload = JSON.parse(uploaded.body.toString("utf8")) as { id: string; name: string; bytes: number; sha256: string };
  assert.match(upload.id, /^upl_[0-9a-f]{12}$/);
  assert.equal(upload.name, "content.tar");
  assert.equal(upload.bytes, fs.statSync(archive).size);
  assert.equal(upload.sha256, crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex"));
  assert.equal(fs.existsSync(path.join(daemon.home, "uploads", `${upload.id}.tar`)), true);

  // An upload that is not there is refused; an empty upload too.
  const missing = await launch(daemon, {
    prompt: "From a missing archive.",
    model: "faux/m1",
    source: { kind: "archive", upload: "upl_000000000000" },
  });
  assert.equal(missing.status, 400);
  assert.equal(codeOf(missing.body), "invalid_source");
  const empty = await postBytes(`${daemon.url}/api/uploads`, daemon.token, Buffer.alloc(0));
  assert.equal(empty.status, 400);
  assert.equal(codeOf(JSON.parse(empty.body.toString("utf8"))), "invalid_request");
  const wrongMethod = await sendMethod(`${daemon.url}/api/uploads`, daemon.token, "GET");
  assert.equal(wrongMethod.status, 405);

  // Launch Session A from the archive. Its prompt carries a canary that must
  // never appear in an export: the export is the Sandbox, not the Session.
  const CANARY = "CANARY-PROMPT-7f3a91";
  const createdA = await launch(daemon, {
    prompt: `Work from the uploaded archive. ${CANARY}`,
    model: "faux/m1",
    autoApproveFinal: true,
    source: { kind: "archive", upload: upload.id },
  });
  assert.equal(createdA.status, 201, JSON.stringify(createdA.body));
  const sessionA = sessionOf(createdA.body);
  // The upload was consumed by the launch.
  assert.equal(fs.existsSync(path.join(daemon.home, "uploads", `${upload.id}.tar`)), false, "the upload is consumed");
  assert.equal(fs.existsSync(path.join(daemon.home, "uploads", `${upload.id}.json`)), false);

  const doneA = await waitForStatus(daemon, sessionA.id, ["completed"], 90_000);
  assert.equal(doneA.status, "completed");
  const treeA = flattenedTree(daemon.home, sessionA.id);
  assert.equal(fs.readFileSync(path.join(treeA, "notes.txt"), "utf8"), "hello from the uploaded archive\n");
  assert.equal(fs.readFileSync(path.join(treeA, "out", "result.txt"), "utf8"), "the worker wrote this\n");
  // The Session really has transcripts: they are outside the Sandbox.
  const transcriptFile = path.join(daemon.home, "sessions", sessionA.id, "agents", "worker", "transcript.jsonl");
  assert.equal(fs.existsSync(transcriptFile), true);
  assert.match(fs.readFileSync(transcriptFile, "utf8"), new RegExp(CANARY));

  // Export the Session's Sandbox: a tar download with the documented headers.
  const first = await getBytes(`${daemon.url}/api/sessions/${sessionA.id}/export`, daemon.token);
  assert.equal(first.status, 200, first.body.toString("utf8").slice(0, 300));
  assert.equal(first.headers.get("content-type"), "application/x-tar");
  assert.equal(
    first.headers.get("content-disposition"),
    `attachment; filename="pat-a-mat-${sessionA.id}.tar"`,
  );
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(Number(first.headers.get("content-length")), first.body.length);
  const sha = crypto.createHash("sha256").update(first.body).digest("hex");
  assert.equal(first.headers.get("x-export-sha256"), sha, "the header names the bytes that were sent");
  assert.ok(first.body.length > 1024);

  // Exporting again gives the same bytes: the archive is deterministic.
  const second = await getBytes(`${daemon.url}/api/sessions/${sessionA.id}/export`, daemon.token);
  assert.equal(second.status, 200);
  assert.equal(
    crypto.createHash("sha256").update(second.body).digest("hex"),
    sha,
    "two exports of the same Sandbox have the same bytes",
  );
  const head = await sendMethod(`${daemon.url}/api/sessions/${sessionA.id}/export`, daemon.token, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "application/x-tar");

  // The export holds the Sandbox's content and nothing else: the same tree
  // the flattened Layer has, no transcripts, no Notes, no store metadata.
  const downloaded = path.join(dir, "downloaded.tar");
  fs.writeFileSync(downloaded, first.body);
  const extracted = path.join(dir, "extracted");
  extractTarFile(downloaded, extracted);
  assert.deepEqual(listing(extracted), listing(treeA), "the export is exactly the Sandbox's content");
  assert.deepEqual(manifestOf(extracted), manifestOf(treeA));
  assert.equal(fs.readFileSync(path.join(extracted, "docs", "link.txt"), "utf8"), "hello from the uploaded archive\n");
  assert.equal(fs.lstatSync(path.join(extracted, "bin", "run.sh")).mode & 0o111, 0o111, "the exec bit round-trips");
  assert.equal(fs.lstatSync(path.join(extracted, "private.txt")).mode & 0o777, 0o600, "file modes round-trip");
  assert.equal(fs.readlinkSync(path.join(extracted, "docs", "link.txt")), "../notes.txt", "symlink targets round-trip");
  const exportedNames = listing(extracted).map((line) => line.split("\t")[0] ?? "");
  for (const forbidden of ["store.json", "transcript.jsonl", "secrets.json", "notes", "exports"]) {
    assert.equal(
      exportedNames.some((name) => name === forbidden || name.startsWith(`${forbidden}/`)),
      false,
      `the export holds no ${forbidden}`,
    );
  }
  assert.equal(first.body.includes(Buffer.from(CANARY)), false, "no prompt, transcript or metadata is in the export");

  // The round trip: import that archive as the source of a new Session.
  const reuploaded = await postBytes(
    `${daemon.url}/api/uploads?name=export.tar`,
    daemon.token,
    first.body,
  );
  assert.equal(reuploaded.status, 201, reuploaded.body.toString("utf8"));
  const uploadB = JSON.parse(reuploaded.body.toString("utf8")) as { id: string };
  const createdB = await launch(daemon, {
    prompt: "Continue from the exported archive.",
    model: "faux/m1",
    autoApproveFinal: true,
    source: { kind: "archive", upload: uploadB.id },
  });
  assert.equal(createdB.status, 201, JSON.stringify(createdB.body));
  const sessionB = sessionOf(createdB.body);
  const treeB = path.join(sandboxRoot(daemon.home, sessionB.id), "layers", "L0001", "tree");
  assert.deepEqual(listing(treeB), listing(treeA), "export, then import, gives the same paths, kinds and modes");
  assert.deepEqual(manifestOf(treeB), manifestOf(treeA), "and the same content, hashes and symlink targets");
  assert.equal(
    fs.readlinkSync(path.join(treeB, "docs", "link.txt")),
    "../notes.txt",
    "the symlink target survived the round trip",
  );
  assert.equal(fs.lstatSync(path.join(treeB, "bin", "run.sh")).mode & 0o111, 0o111);

  const doneB = await waitForStatus(daemon, sessionB.id, ["completed"], 90_000);
  assert.equal(doneB.status, "completed");

  // Export errors: an unknown Session is 404, and an archived Sandbox is 409.
  const unknown = await getBytes(`${daemon.url}/api/sessions/ses_000000000000/export`, daemon.token);
  assert.equal(unknown.status, 404);
  assert.equal(codeOf(JSON.parse(unknown.body.toString("utf8"))), "not_found");
  const store = openSandbox({ root: sandboxStoreRoot(daemon.home, sessionA.id) });
  try {
    store.archive();
  } finally {
    store.close();
  }
  const archived = await getBytes(`${daemon.url}/api/sessions/${sessionA.id}/export`, daemon.token);
  assert.equal(archived.status, 409);
  assert.equal(codeOf(JSON.parse(archived.body.toString("utf8"))), "invalid_state");
});

test("an upload over the archive size cap is refused with 413, and a bad archive fails the launch", async (t) => {
  const dir = tempDir(t, "pat-a-mat-sources-");
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: basicScript(dir) } });
  t.after(() => daemon.stop());

  const big = Buffer.alloc(ARCHIVE_LIMITS.maxBytes + 1, 0x41);
  const refused = await postBytes(`${daemon.url}/api/uploads`, daemon.token, big);
  assert.equal(refused.status, 413);
  assert.equal(codeOf(JSON.parse(refused.body.toString("utf8"))), "payload_too_large");
  const uploads = path.join(daemon.home, "uploads");
  assert.equal(fs.existsSync(uploads) ? fs.readdirSync(uploads).length : 0, 0, "a refused upload stores nothing");

  // Something that is not a tar: the upload is accepted, the launch is refused,
  // and the upload is kept so the Operator can try again.
  const upload = await postBytes(`${daemon.url}/api/uploads?name=not-a-tar.tar`, daemon.token, Buffer.from("not really a tar"));
  assert.equal(upload.status, 201);
  const uploadId = (JSON.parse(upload.body.toString("utf8")) as { id: string }).id;
  const failed = await launch(daemon, {
    prompt: "From a corrupt archive.",
    model: "faux/m1",
    source: { kind: "archive", upload: uploadId },
  });
  assert.equal(failed.status, 400);
  assert.equal(codeOf(failed.body), "invalid_source");
  assert.equal(fs.existsSync(path.join(daemon.home, "uploads", `${uploadId}.tar`)), true);
  assert.equal(((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as { sessions: unknown[] }).sessions.length, 0);

  // A launch request with a source the schema does not know is invalid_request.
  const unknownKind = await launch(daemon, {
    prompt: "Unknown source.",
    model: "faux/m1",
    source: { kind: "carrier-pigeon" },
  });
  assert.equal(unknownKind.status, 400);
  assert.equal(codeOf(unknownKind.body), "invalid_request");
});
