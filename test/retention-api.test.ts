/**
 * Retention and disk over the daemon API (seam 1, ticket 14), with no Podman:
 * a daemon started on a data directory seeded with finished Sessions (real
 * Sandbox stores holding two git repositories each, transcripts, Plans and
 * usage records).
 *
 * Covers the shape and the codes of the new routes:
 *
 *   GET  /api/storage                      free space, the guard, all Sessions, all Layers
 *   GET  /api/sessions/{id}/hazards        the git hazard scan, every hazard type, per repository
 *   POST /api/sessions/{id}/archive        200 Session, idempotent
 *   POST /api/sessions/{id}/delete         200 Tombstone, idempotent, usage totals unchanged
 *   POST /api/sessions/{id}/purge          200 what was removed, usage totals drop, second call 404
 *   GET  /api/tombstones                   every Tombstone
 *   GET  /api/usage                        still counts a deleted Session, drops a purged one
 *
 * Every response is checked against the shared schema, because the schema is
 * what the CLI and the Dashboard compile against.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import {
  GitHazardReport as GitHazardReportSchema,
  PurgeResponse as PurgeResponseSchema,
  Session as SessionSchema,
  SessionStorage as SessionStorageSchema,
  StorageReport as StorageReportSchema,
  Tombstone as TombstoneSchema,
  TombstoneListResponse as TombstoneListResponseSchema,
  type GitHazardReport,
  type PurgeResponse,
  type Session,
  type StorageReport,
  type Tombstone,
} from "../src/schema.ts";
import { getJson, postJson, sendMethod, startDaemonProcess, type DaemonHandle } from "./helpers/daemon.ts";
import { makeHazardRepo } from "./helpers/gitfixtures.ts";
import { retentionMechanismsOk, seedRetentionSession } from "./helpers/retention.ts";

function codeOf(body: unknown): string {
  return (body as { error?: { code?: string } } | null)?.error?.code ?? "";
}

test("the storage, hazard scan, archive, delete and purge routes answer with their shared shapes, and usage survives a delete but not a purge", async (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-retention-api-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remotes = path.join(dir, "remotes");
  // Two repositories with hazards in every seeded Sandbox: `repo-a` at the
  // root and `sub/repo-b` nested, so the scan has two of them to report.
  const fixture = path.join(dir, "fixture");
  makeHazardRepo(path.join(fixture, "repo-a"), path.join(remotes, "a.git"));
  const nested = makeHazardRepo(path.join(fixture, "sub", "repo-b"), path.join(remotes, "b.git"));

  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const toArchive = seedRetentionSession(home, { fixture, prompt: "Archive this one\nsecond line" });
  const toDelete = seedRetentionSession(home, { fixture, prompt: "Delete this one" });
  const toPurge = seedRetentionSession(home, { fixture, checkpoint: true, prompt: "Purge this one" });
  const daemon: DaemonHandle = await startDaemonProcess({ home });
  t.after(() => daemon.stop());
  const api = (route: string): string => `${daemon.url}${route}`;

  // -- GET /api/storage ----------------------------------------------------
  const storageResponse = await getJson(api("/api/storage"), daemon.token);
  assert.equal(storageResponse.status, 200, JSON.stringify(storageResponse.body));
  assert.ok(Value.Check(StorageReportSchema, storageResponse.body), "the report matches the shared schema");
  const storage = storageResponse.body as StorageReport;
  assert.equal(storage.filesystem.path, fs.realpathSync(home));
  assert.ok(storage.filesystem.freeBytes > 0);
  assert.ok(storage.filesystem.totalBytes >= storage.filesystem.freeBytes);
  assert.equal(storage.guard.active, false);
  assert.equal(storage.guard.thresholdBytes, 10 * 1024 ** 3, "the default threshold is 10 GiB");
  for (const seeded of [toArchive, toDelete, toPurge]) {
    const entry = storage.sessions.find((row) => row.sessionId === seeded.id);
    assert.ok(entry !== undefined, `Session ${seeded.id} is listed with its disk use`);
    assert.equal(entry.archived, false);
    assert.equal(entry.layers.length, seeded.layers.length, "each Layer of its Sandbox is listed");
    assert.ok(entry.totalBytes > 0);
    assert.ok(entry.layers.every((layer) => layer.bytes >= 0 && Number.isInteger(layer.entries)));
  }
  assert.equal((await sendMethod(api("/api/storage"), daemon.token, "POST")).status, 405);

  // -- GET /api/sessions/{id}/storage --------------------------------------
  const one = await getJson(api(`/api/sessions/${toArchive.id}/storage`), daemon.token);
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.ok(Value.Check(SessionStorageSchema, one.body), "one Session's row matches the shared schema");
  assert.deepEqual(
    one.body,
    storage.sessions.find((row) => row.sessionId === toArchive.id),
    "it is the row of the whole report, from the same measurement",
  );
  assert.equal((await getJson(api("/api/sessions/ses_nope/storage"), daemon.token)).status, 404);
  assert.equal((await sendMethod(api(`/api/sessions/${toArchive.id}/storage`), daemon.token, "POST")).status, 405);
  assert.equal((await getJson(api("/api/storage/extra"), daemon.token)).status, 404);

  // -- GET /api/sessions/{id}/hazards --------------------------------------
  const hazardsResponse = await getJson(api(`/api/sessions/${toArchive.id}/hazards`), daemon.token);
  assert.equal(hazardsResponse.status, 200, JSON.stringify(hazardsResponse.body));
  assert.ok(Value.Check(GitHazardReportSchema, hazardsResponse.body), "the scan matches the shared schema");
  const hazards = hazardsResponse.body as GitHazardReport;
  assert.equal(hazards.hasHazards, true);
  assert.deepEqual(
    hazards.repos.map((repo) => repo.path),
    ["repo-a", "sub/repo-b"],
    "both repositories of the Sandbox are reported, by path",
  );
  const nestedReport = hazards.repos.find((repo) => repo.path === "sub/repo-b");
  assert.ok(nestedReport !== undefined);
  assert.deepEqual(nestedReport.unpushedCommits, [nested.localCommit]);
  assert.deepEqual(nestedReport.localOnlyBranches, [nested.branch]);
  assert.deepEqual(nestedReport.uncommitted, [" M README.md"]);
  assert.equal(nestedReport.stashes.length, 1);
  assert.equal((await getJson(api("/api/sessions/ses_nope/hazards"), daemon.token)).status, 404);
  assert.equal((await sendMethod(api(`/api/sessions/${toArchive.id}/hazards`), daemon.token, "POST")).status, 405);

  const usageBefore = (await getJson(api("/api/usage"), daemon.token)).body as {
    totals: { requests: number; costMicros: number };
    bySession: Array<{ sessionId: string }>;
  };
  assert.equal(usageBefore.totals.requests, 6, "three seeded Sessions, two requests each");
  const deletedSessionUsage = usageBefore.bySession.find((entry) => entry.sessionId === toDelete.id);
  assert.ok(deletedSessionUsage !== undefined);

  // -- POST /api/sessions/{id}/archive -------------------------------------
  const archived = await postJson(api(`/api/sessions/${toArchive.id}/archive`), daemon.token, {});
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.ok(Value.Check(SessionSchema, archived.body), "an archive answers the Session");
  const archivedSession = archived.body as Session;
  assert.equal(archivedSession.archived, true);
  assert.notEqual(archivedSession.archivedAt, null);
  assert.equal(archivedSession.status, "completed");
  // Idempotent: the same body comes back.
  const archivedAgain = await postJson(api(`/api/sessions/${toArchive.id}/archive`), daemon.token, {});
  assert.equal(archivedAgain.status, 200);
  assert.deepEqual(archivedAgain.body, archived.body);
  // The record is read-only over HTTP too.
  for (const route of ["pause", "resume", "abort", "final-approval"]) {
    const refused = await postJson(api(`/api/sessions/${toArchive.id}/${route}`), daemon.token, {});
    assert.equal(refused.status, 409, `${route} on an archived Session`);
    assert.equal(codeOf(refused.body), "invalid_state");
    assert.match((refused.body as { error: { message: string } }).error.message, /archived/);
  }
  // Its transcripts are still readable, its Sandbox is gone, and the storage
  // report says so.
  const page = await getJson(api(`/api/sessions/${toArchive.id}/agents/worker/transcript?limit=50`), daemon.token);
  assert.equal(page.status, 200);
  assert.equal((page.body as { total: number }).total, 3, "the transcript survives an archive");
  const hazardsAfterArchive = await getJson(api(`/api/sessions/${toArchive.id}/hazards`), daemon.token);
  assert.equal(hazardsAfterArchive.status, 200);
  assert.deepEqual(hazardsAfterArchive.body, { repos: [], hasHazards: false }, "an archived Sandbox has nothing to scan");
  const storageAfterArchive = (await getJson(api("/api/storage"), daemon.token)).body as StorageReport;
  const archivedEntry = storageAfterArchive.sessions.find((row) => row.sessionId === toArchive.id);
  assert.ok(archivedEntry !== undefined);
  assert.equal(archivedEntry.archived, true);
  assert.deepEqual(archivedEntry.layers, []);
  assert.equal(archivedEntry.categories.find((entry) => entry.name === "layers")?.bytes, 0);
  assert.equal(fs.existsSync(path.join(toArchive.paths.sandbox, "layers")), false);
  assert.equal(fs.existsSync(toArchive.paths.transcripts.worker as string), true);
  assert.equal(fs.existsSync(toArchive.paths.plan), true);
  assert.equal(fs.existsSync(toArchive.paths.caches), false);
  assert.equal((await sendMethod(api(`/api/sessions/${toArchive.id}/archive`), daemon.token, "GET")).status, 405);

  // -- POST /api/sessions/{id}/delete --------------------------------------
  const deleted = await postJson(api(`/api/sessions/${toDelete.id}/delete`), daemon.token, {});
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.ok(Value.Check(TombstoneSchema, deleted.body), "a delete answers a Tombstone");
  const tombstone = deleted.body as Tombstone;
  assert.equal(tombstone.sessionId, toDelete.id);
  assert.equal(tombstone.title, "Delete this one");
  assert.equal(tombstone.project, null);
  assert.deepEqual(tombstone.prLinks, []);
  assert.deepEqual(tombstone.outcome, { status: "completed", error: null });
  assert.equal(tombstone.usage.requests, 2);
  assert.equal(tombstone.usage.costMicros, 1000 * 3 + 100 * 15 + 200 * 3 + 10 * 15);
  assert.equal(fs.existsSync(toDelete.paths.sessionDir), false, "its directory is gone");
  assert.equal((await getJson(api(`/api/sessions/${toDelete.id}`), daemon.token)).status, 404);
  const list = (await getJson(api("/api/sessions"), daemon.token)).body as { sessions: Session[] };
  assert.equal(list.sessions.some((session) => session.id === toDelete.id), false, "it is not in the Session list");
  const again = await postJson(api(`/api/sessions/${toDelete.id}/delete`), daemon.token, {});
  assert.equal(again.status, 200, "deleting again is idempotent");
  assert.deepEqual(again.body, deleted.body);

  const tombstonesResponse = await getJson(api("/api/tombstones"), daemon.token);
  assert.equal(tombstonesResponse.status, 200);
  assert.ok(Value.Check(TombstoneListResponseSchema, tombstonesResponse.body));
  assert.deepEqual(
    (tombstonesResponse.body as { tombstones: Tombstone[] }).tombstones.map((entry) => entry.sessionId),
    [toDelete.id],
  );
  assert.equal((await sendMethod(api("/api/tombstones"), daemon.token, "POST")).status, 405);

  // **Usage totals survive a delete**: the report is unchanged and the deleted
  // Session is still listed in it.
  const usageAfterDelete = (await getJson(api("/api/usage"), daemon.token)).body as typeof usageBefore;
  assert.deepEqual(usageAfterDelete.totals, usageBefore.totals, "a delete moves no usage total");
  assert.ok(
    usageAfterDelete.bySession.some((entry) => entry.sessionId === toDelete.id),
    "the deleted Session is still in the usage history",
  );

  // -- POST /api/sessions/{id}/purge ---------------------------------------
  const purged = await postJson(api(`/api/sessions/${toPurge.id}/purge`), daemon.token, {});
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  assert.ok(Value.Check(PurgeResponseSchema, purged.body), "a purge answers what it removed");
  const purgeBody = purged.body as PurgeResponse;
  assert.equal(purgeBody.sessionId, toPurge.id);
  assert.deepEqual([...purgeBody.removed].sort(), ["files", "session", "usageRecords"]);
  assert.equal(purgeBody.usageRecordsRemoved, 2);
  assert.ok(purgeBody.bytesFreed > 0);
  assert.equal(fs.existsSync(toPurge.paths.sessionDir), false);
  assert.equal((await getJson(api(`/api/sessions/${toPurge.id}`), daemon.token)).status, 404);
  const secondPurge = await postJson(api(`/api/sessions/${toPurge.id}/purge`), daemon.token, {});
  assert.equal(secondPurge.status, 404, "nothing is left to purge");
  assert.equal(codeOf(secondPurge.body), "not_found");

  // **A purge drops the usage totals**: the purged Session's two requests go.
  const usageAfterPurge = (await getJson(api("/api/usage"), daemon.token)).body as typeof usageBefore;
  assert.equal(usageAfterPurge.totals.requests, usageBefore.totals.requests - 2);
  assert.equal(
    usageAfterPurge.bySession.some((entry) => entry.sessionId === toPurge.id),
    false,
    "a purged Session is gone from the usage history",
  );
  assert.ok(
    usageAfterPurge.bySession.some((entry) => entry.sessionId === toDelete.id),
    "the deleted one is still there",
  );

  // Purging the deleted Session finishes the job: its Tombstone and its usage
  // records go, and the totals drop by the rest.
  const finish = await postJson(api(`/api/sessions/${toDelete.id}/purge`), daemon.token, {});
  assert.equal(finish.status, 200, JSON.stringify(finish.body));
  assert.deepEqual([...(finish.body as PurgeResponse).removed].sort(), ["tombstone", "usageRecords"]);
  assert.deepEqual(
    (await getJson(api("/api/tombstones"), daemon.token)).body,
    { tombstones: [] },
    "no Tombstone is left behind",
  );
  const usageAtEnd = (await getJson(api("/api/usage"), daemon.token)).body as typeof usageBefore;
  assert.equal(usageAtEnd.totals.requests, 2, "only the archived Session's two requests are left");
  assert.deepEqual(
    usageAtEnd.bySession.map((entry) => entry.sessionId),
    [toArchive.id],
    "the archived Session is the only one left in the history",
  );

  // An unknown Session is a 404 on every retention route.
  for (const route of ["archive", "delete", "purge"]) {
    const missing = await postJson(api(`/api/sessions/ses_nope/${route}`), daemon.token, {});
    assert.equal(missing.status, 404, `${route} of an unknown Session`);
    assert.equal(codeOf(missing.body), "not_found");
  }
});

test("the disk guard's threshold is a Setting: it defaults to 10 GiB, is validated, and refuses a bad value", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const initial = (await getJson(`${daemon.url}/api/settings`, daemon.token)).body as { diskGuardFreeBytes: number };
  assert.equal(initial.diskGuardFreeBytes, 10 * 1024 ** 3, "10 GB, read as 10 GiB");
  assert.equal(DEFAULT_THRESHOLD, initial.diskGuardFreeBytes);

  const saved = await postJson(`${daemon.url}/api/settings`, daemon.token, {});
  assert.equal(saved.status, 405, "settings are PUT, not POST");
  const put = await fetch(`${daemon.url}/api/settings`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ diskGuardFreeBytes: 1024 ** 3 }),
  });
  assert.equal(put.status, 200);
  assert.equal(((await put.json()) as { diskGuardFreeBytes: number }).diskGuardFreeBytes, 1024 ** 3);
  for (const bad of [-1, 1.5, "many", null, 1024 ** 6]) {
    const refused = await fetch(`${daemon.url}/api/settings`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ diskGuardFreeBytes: bad }),
    });
    assert.equal(refused.status, 400, `diskGuardFreeBytes ${JSON.stringify(bad)} is refused`);
    assert.equal(codeOf(await refused.json()), "invalid_request");
  }
  const after = (await getJson(`${daemon.url}/api/settings`, daemon.token)).body as { diskGuardFreeBytes: number };
  assert.equal(after.diskGuardFreeBytes, 1024 ** 3, "a refused value changed nothing");

  // The guard is alive in this daemon and never crossed on a host with room to
  // spare: the notes endpoint answers with its (possibly empty) list.
  const notices = await getJson(`${daemon.url}/api/notices`, daemon.token);
  assert.equal(notices.status, 200);
  const body = notices.body as { notices: Array<{ id: string }> };
  assert.ok(Array.isArray(body.notices));
  assert.equal((await postJson(`${daemon.url}/api/notices/ntc_nope/read`, daemon.token, {})).status, 404);
});

/** 10 GiB, written out: what the spec's "default 10 GB" means in bytes here. */
const DEFAULT_THRESHOLD = 10 * 1024 ** 3;
