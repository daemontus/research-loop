/**
 * Transcript paging (ticket 11): cursor-paged reads backed by a line-offset
 * index, with stable cursors while entries are appended, a hard page cap and
 * no endpoint that returns a whole transcript.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { Session, TranscriptPage } from "../src/schema.ts";
import {
  MAX_TRANSCRIPT_PAGE,
  TranscriptWriter,
  readTranscript,
  resetTranscriptIndex,
  transcriptIndexStats,
  transcriptPath,
} from "../src/transcripts/transcript.ts";
import { getJson, removeTestHome, startDaemonProcess } from "./helpers/daemon.ts";
import { seedCompletedSession } from "./helpers/seed.ts";

const META = { sessionId: "ses_index", agentId: "agt_index", slot: "worker" };

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-paging-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTurn(writer: TranscriptWriter, text: string): void {
  writer.append({
    source: "factory",
    purpose: "nudge",
    message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } as never,
  });
}

function seqsOf(page: { entries: Array<{ seq: number }> }): number[] {
  return page.entries.map((entry) => entry.seq);
}

// ---------------------------------------------------------------------------
// the pager unit: cursors and the index
// ---------------------------------------------------------------------------

test("cursor paging is stable while entries are appended: no duplicate, no skip", (t) => {
  resetTranscriptIndex();
  const dir = tempDir(t);
  const file = transcriptPath(dir, "ses_1", "worker");
  const writer = new TranscriptWriter(file, META);
  for (let index = 1; index <= 25; index += 1) writeTurn(writer, `message ${index}`);

  const seen: number[] = [];
  let page = readTranscript(file, { after: 0, limit: 10 });
  assert.deepEqual(seqsOf(page), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(page.nextCursor, "10");
  assert.equal(page.prevCursor, null);
  assert.equal(page.hasMore, true);
  assert.equal(page.hasOlder, false);
  assert.equal(page.index, 0);
  assert.equal(page.total, 25);
  assert.equal(page.lastSeq, 25);
  assert.ok(Value.Check(TranscriptPage, page));
  seen.push(...seqsOf(page));

  // More entries arrive while the client pages: cursors are `seq` values, so
  // they never point at a shifted position.
  for (let index = 26; index <= 32; index += 1) writeTurn(writer, `message ${index}`);
  page = readTranscript(file, { after: Number(page.nextCursor), limit: 10 });
  assert.deepEqual(seqsOf(page), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.equal(page.total, 32);
  seen.push(...seqsOf(page));

  for (let index = 33; index <= 35; index += 1) writeTurn(writer, `message ${index}`);
  page = readTranscript(file, { after: Number(page.nextCursor), limit: 10 });
  assert.deepEqual(seqsOf(page), [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
  assert.equal(page.index, 20);
  seen.push(...seqsOf(page));

  page = readTranscript(file, { after: Number(page.nextCursor), limit: 10 });
  assert.deepEqual(seqsOf(page), [31, 32, 33, 34, 35]);
  assert.equal(page.nextCursor, null, "the end of the transcript has no next page");
  assert.equal(page.hasMore, false);
  assert.equal(page.lastSeq, 35);
  assert.equal(page.total, 35);
  seen.push(...seqsOf(page));
  writer.close();

  assert.deepEqual(
    seen,
    Array.from({ length: 35 }, (_, index) => index + 1),
    "every entry was seen exactly once, in order",
  );
});

test("the backward cursor (`before`) pages towards older entries while appends continue", (t) => {
  resetTranscriptIndex();
  const dir = tempDir(t);
  const file = transcriptPath(dir, "ses_2", "worker");
  const writer = new TranscriptWriter(file, META);
  for (let index = 1; index <= 40; index += 1) writeTurn(writer, `message ${index}`);
  writer.close();

  // The Dashboard's way in: a one-entry page from the start tells the newest
  // seq; then the newest page comes back with `before=<lastSeq + 1>`.
  const head = readTranscript(file, { after: 0, limit: 1 });
  assert.equal(head.lastSeq, 40);
  let page = readTranscript(file, { before: head.lastSeq + 1, limit: 12 });
  assert.deepEqual(seqsOf(page), [29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
  assert.equal(page.prevCursor, "29");
  assert.equal(page.nextCursor, null);
  assert.equal(page.hasMore, false);
  assert.equal(page.hasOlder, true);
  assert.equal(page.index, 28);

  const newest: number[] = [...seqsOf(page)];
  // New entries are appended while the Operator scrolls back: the older pages
  // are immutable, and the newest page stays anchored by `nextCursor`.
  const appender = new TranscriptWriter(file, META);
  for (let index = 41; index <= 43; index += 1) writeTurn(appender, `message ${index}`);
  appender.close();

  page = readTranscript(file, { before: Number(page.prevCursor), limit: 12 });
  assert.deepEqual(seqsOf(page), [17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28]);
  assert.equal(page.nextCursor, "28", "the cursor towards the page just newer");
  assert.equal(page.hasMore, true);
  newest.unshift(...seqsOf(page));

  page = readTranscript(file, { before: Number(page.prevCursor), limit: 12 });
  assert.deepEqual(seqsOf(page), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  newest.unshift(...seqsOf(page));

  page = readTranscript(file, { before: Number(page.prevCursor), limit: 12 });
  assert.deepEqual(seqsOf(page), [1, 2, 3, 4]);
  assert.equal(page.prevCursor, null, "entry 1 has no older page");
  assert.equal(page.hasOlder, false);
  assert.equal(page.index, 0);
  newest.unshift(...seqsOf(page));

  assert.deepEqual(
    newest,
    Array.from({ length: 40 }, (_, index) => index + 1),
    "paging back from the newest page visits every entry once, in order",
  );

  // The next newer page from the oldest page walks the same entries forward.
  const forward = readTranscript(file, { after: 4, limit: 12 });
  assert.deepEqual(seqsOf(forward), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

  // And the appended entries are there.
  const afterAll = readTranscript(file, { after: 40, limit: 10 });
  assert.deepEqual(seqsOf(afterAll), [41, 42, 43]);
  assert.equal(afterAll.nextCursor, null);
});

test("a page never holds more than MAX_TRANSCRIPT_PAGE entries, whatever `limit` asks for", (t) => {
  resetTranscriptIndex();
  const dir = tempDir(t);
  const file = transcriptPath(dir, "ses_3", "worker");
  const writer = new TranscriptWriter(file, META);
  const total = MAX_TRANSCRIPT_PAGE * 2 + 17;
  for (let index = 1; index <= total; index += 1) writeTurn(writer, `message ${index}`);
  writer.close();

  const first = readTranscript(file, { after: 0, limit: 100_000 });
  assert.equal(first.entries.length, MAX_TRANSCRIPT_PAGE, "a huge limit is capped");
  assert.equal(first.nextCursor, String(MAX_TRANSCRIPT_PAGE));
  assert.equal(first.hasMore, true);
  assert.equal(first.total, total);

  const second = readTranscript(file, { after: Number(first.nextCursor), limit: 100_000 });
  assert.equal(second.entries.length, MAX_TRANSCRIPT_PAGE);
  assert.equal(second.index, MAX_TRANSCRIPT_PAGE);

  const last = readTranscript(file, { after: Number(second.nextCursor), limit: 100_000 });
  assert.equal(last.entries.length, 17);
  assert.equal(last.nextCursor, null);
  assert.equal(last.hasMore, false);

  const defaulted = readTranscript(file, { after: 0 });
  assert.equal(defaulted.entries.length, 200, "the default page size is 200");

  const backwards = readTranscript(file, { before: total + 1, limit: 100_000 });
  assert.equal(backwards.entries.length, MAX_TRANSCRIPT_PAGE, "a backward page is capped too");
  assert.equal(backwards.hasOlder, true);
});

test("the line-offset index survives truncation, torn tails, rewrites and replacement", (t) => {
  resetTranscriptIndex();
  const dir = tempDir(t);
  const file = transcriptPath(dir, "ses_4", "worker");
  const writer = new TranscriptWriter(file, META);
  for (let index = 1; index <= 60; index += 1) writeTurn(writer, `message ${index}`);
  writer.close();

  assert.equal(readTranscript(file, { after: 0, limit: 100 }).total, 60, "the index is built once");

  // Truncation: the file is cut back to its first 10 entries. A stale index
  // keyed only on the path would still report 60.
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const tenLines = `${lines.slice(0, 10).join("\n")}\n`;
  fs.truncateSync(file, Buffer.byteLength(tenLines));
  let page = readTranscript(file, { after: 0, limit: 100 });
  assert.equal(page.total, 10, "a smaller file is re-indexed from the start");
  assert.deepEqual(
    seqsOf(page),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  assert.equal(page.lastSeq, 10);

  // A torn half line at the end is never an entry, and reindexing ignores it.
  fs.appendFileSync(file, '{"seq":11,"id":"half","at":"2026-01-01T00:00:00.000Z","sessionId":"ses_4","message":{"role":"assi');
  page = readTranscript(file, { after: 0, limit: 100 });
  assert.equal(page.total, 10, "the half-written line is not an entry");

  // The writer repairs the torn tail and continues the sequence.
  const repaired = new TranscriptWriter(file, META);
  assert.equal(repaired.repairedTornTail, true);
  writeTurn(repaired, "message 11");
  repaired.close();
  page = readTranscript(file, { after: 10, limit: 10 });
  assert.deepEqual(seqsOf(page), [11], "the entry appended after the repair is paged");
  assert.equal(page.total, 11);

  // A second truncation below the indexed prefix, followed by new content.
  fs.truncateSync(file, Buffer.byteLength(tenLines));
  page = readTranscript(file, { after: 0, limit: 100 });
  assert.equal(page.total, 10);
  const refilled = new TranscriptWriter(file, META);
  for (let index = 11; index <= 14; index += 1) writeTurn(refilled, `refilled ${index}`);
  refilled.close();
  page = readTranscript(file, { after: 0, limit: 100 });
  assert.equal(page.total, 14);
  assert.match(JSON.stringify(page.entries[10]?.message), /refilled 11/);

  // The same size with a new mtime: rewritten in place, so it is re-read.
  const before = fs.readFileSync(file);
  const edited = Buffer.from(before.toString("utf8").replace("refilled 11", "replaced 11"));
  assert.equal(edited.length, before.length, "the rewrite keeps the file size");
  fs.writeFileSync(file, edited);
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(file, future, future);
  page = readTranscript(file, { after: 0, limit: 100 });
  assert.match(JSON.stringify(page.entries[10]?.message), /replaced 11/, "a same-size rewrite is re-indexed");

  // A replaced file (a new inode) that is smaller: no stale entries survive.
  const replacement = path.join(dir, "replacement.jsonl");
  const replaced = new TranscriptWriter(replacement, META);
  for (let index = 1; index <= 4; index += 1) writeTurn(replaced, `replacement ${index}`);
  replaced.close();
  fs.renameSync(replacement, file);
  page = readTranscript(file, { after: 0, limit: 100 });
  assert.equal(page.total, 4, "a new inode invalidates the old index");
  assert.match(JSON.stringify(page.entries[0]?.message), /replacement 1/);

  // A vanished transcript is an empty page.
  fs.rmSync(file);
  page = readTranscript(file, { after: 0, limit: 100 });
  assert.equal(page.total, 0);
  assert.deepEqual(page.entries, []);
});

test("a page request reads the index, not the file: new appends scan only the appended bytes", (t) => {
  resetTranscriptIndex();
  const dir = tempDir(t);
  const file = transcriptPath(dir, "ses_5", "worker");
  const writer = new TranscriptWriter(file, META);
  for (let index = 1; index <= 4000; index += 1) writeTurn(writer, `message ${index}`);
  writer.close();
  const size = fs.statSync(file).size;
  assert.ok(size > 100_000, `the transcript is large enough to matter: ${size} bytes`);

  resetTranscriptIndex();
  const first = readTranscript(file, { after: 0, limit: 40 });
  assert.equal(first.entries.length, 40);
  assert.equal(transcriptIndexStats.scans, 1, "the first page builds the index once");
  assert.equal(transcriptIndexStats.bytesScanned, size, "the build reads the file once");

  const afterBuild = { ...transcriptIndexStats };
  const second = readTranscript(file, { after: 2000, limit: 40 });
  assert.equal(second.entries[0]?.seq, 2001);
  assert.equal(transcriptIndexStats.bytesScanned, afterBuild.bytesScanned, "a page scans no bytes");
  assert.equal(transcriptIndexStats.cacheHits, afterBuild.cacheHits + 1);

  const appender = new TranscriptWriter(file, META);
  for (let index = 4001; index <= 4003; index += 1) writeTurn(appender, `appended ${index}`);
  appender.close();
  const appendedBytes = fs.statSync(file).size - size;
  assert.ok(appendedBytes > 0 && appendedBytes < 2000);

  const afterAppend = readTranscript(file, { after: 4000, limit: 10 });
  assert.deepEqual(seqsOf(afterAppend), [4001, 4002, 4003]);
  assert.equal(transcriptIndexStats.incrementalScans, 1, "the append was scanned incrementally");
  assert.equal(
    transcriptIndexStats.bytesScanned,
    afterBuild.bytesScanned + appendedBytes,
    "only the appended bytes were read, not the whole file",
  );
});

// ---------------------------------------------------------------------------
// the API: a real daemon on a seeded data directory
// ---------------------------------------------------------------------------

test("the transcript API pages by cursor, caps every page and never returns the whole transcript", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-paging-api-"));
  const SENTINEL = "SENTINEL-10b0e5-a-whole-transcript-must-not-leak";
  const seeded = seedCompletedSession(home, {
    prompt: "A Session whose transcript is 1200 entries long.",
    transcripts: [
      {
        slot: "worker",
        role: "worker",
        count: 1200,
        text: (seq) => (seq === 1000 ? `${SENTINEL} at entry 1000` : `worker entry ${seq}`),
      },
      { slot: "reviewer", role: "reviewer", count: 5, text: (seq) => `reviewer entry ${seq}` },
    ],
  });
  const daemon = await startDaemonProcess({ home });
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
  });
  const transcriptUrl = (query: string): string =>
    `${daemon.url}/api/sessions/${seeded.id}/agents/worker/transcript${query}`;

  // A huge limit is clamped to the page cap; the page says where it sits.
  const huge = await getJson(transcriptUrl("?after=0&limit=100000"), daemon.token);
  assert.equal(huge.status, 200);
  assert.ok(Value.Check(TranscriptPage, huge.body), "the page matches the shared schema");
  const first = huge.body as TranscriptPage;
  assert.equal(first.entries.length, MAX_TRANSCRIPT_PAGE, "a page is capped at MAX_TRANSCRIPT_PAGE");
  assert.equal(first.index, 0);
  assert.equal(first.hasOlder, false);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, String(MAX_TRANSCRIPT_PAGE));
  assert.equal(first.prevCursor, null);
  assert.equal(first.total, 1200);
  assert.equal(first.lastSeq, 1200);

  // Walking forward with nextCursor visits every entry once, in order.
  const seen: number[] = [];
  let cursor: string | null = "0";
  let pages = 0;
  while (cursor !== null) {
    const response = await getJson(transcriptUrl(`?after=${cursor}&limit=500`), daemon.token);
    assert.equal(response.status, 200);
    const page = response.body as TranscriptPage;
    assert.ok(page.entries.length <= MAX_TRANSCRIPT_PAGE);
    seen.push(...seqsOf(page));
    cursor = page.nextCursor;
    pages += 1;
    assert.ok(pages <= 10, "paging terminates");
  }
  assert.equal(pages, 3);
  assert.deepEqual(
    seen,
    Array.from({ length: 1200 }, (_, index) => index + 1),
    "every entry once, in order",
  );

  // Backward paging from the newest entry with `before`.
  const newest = await getJson(transcriptUrl("?before=1201&limit=250"), daemon.token);
  const newestPage = newest.body as TranscriptPage;
  assert.deepEqual(seqsOf(newestPage), Array.from({ length: 250 }, (_, index) => 951 + index));
  assert.equal(newestPage.index, 950);
  assert.equal(newestPage.hasOlder, true);
  assert.equal(newestPage.hasMore, false);
  assert.equal(newestPage.nextCursor, null);
  assert.equal(newestPage.prevCursor, "951");

  const older = await getJson(transcriptUrl("?before=951&limit=50"), daemon.token);
  const olderPage = older.body as TranscriptPage;
  assert.deepEqual(seqsOf(olderPage), Array.from({ length: 50 }, (_, index) => 901 + index));
  assert.equal(olderPage.index, 900);
  assert.equal(olderPage.hasMore, true);
  assert.equal(olderPage.nextCursor, "950");
  assert.equal(olderPage.prevCursor, "901");

  const nextNewer = await getJson(transcriptUrl("?after=950&limit=50"), daemon.token);
  assert.deepEqual(
    seqsOf(nextNewer.body as TranscriptPage),
    Array.from({ length: 50 }, (_, index) => 951 + index),
  );

  // A default page is 200 entries; a bad cursor or limit is a 400.
  assert.equal(((await getJson(transcriptUrl(""), daemon.token)).body as TranscriptPage).entries.length, 200);
  for (const query of ["?after=0&before=5", "?limit=0", "?limit=abc", "?after=-1", "?before=0"]) {
    const bad = await getJson(transcriptUrl(query), daemon.token);
    assert.equal(bad.status, 400, `${query} is refused`);
    assert.equal((bad.body as { error: { code: string } }).error.code, "invalid_request");
  }

  // Append 30 entries to the transcript while paging: the cursors stay stable.
  const writer = new TranscriptWriter(transcriptPath(home, seeded.id, "worker"), {
    sessionId: seeded.id,
    agentId: seeded.agentIds.worker ?? "agt_worker",
    slot: "worker",
  });
  for (let seq = 1201; seq <= 1230; seq += 1) {
    writer.append({
      source: "factory",
      purpose: "nudge",
      message: { role: "user", content: [{ type: "text", text: `appended ${seq}` }], timestamp: seq } as never,
    });
  }
  writer.close();
  const appended = await getJson(transcriptUrl("?after=1200&limit=10"), daemon.token);
  const appendedPage = appended.body as TranscriptPage;
  assert.deepEqual(seqsOf(appendedPage), [1201, 1202, 1203, 1204, 1205, 1206, 1207, 1208, 1209, 1210]);
  assert.equal(appendedPage.total, 1230);
  assert.equal(appendedPage.lastSeq, 1230);
  assert.equal(appendedPage.hasMore, true);
  const rest = await getJson(transcriptUrl("?after=1210&limit=50"), daemon.token);
  assert.deepEqual(
    seqsOf(rest.body as TranscriptPage),
    Array.from({ length: 20 }, (_, index) => 1211 + index),
  );

  // No endpoint returns a whole transcript. The Session record carries no
  // transcript content, and every other GET route is free of the sentinel:
  // it lives only in entry 1000, far beyond any page cap.
  const session = await getJson(`${daemon.url}/api/sessions/${seeded.id}`, daemon.token);
  assert.equal(session.status, 200);
  assert.ok(Value.Check(Session, session.body), "the Session detail matches the shared schema");
  assert.equal(JSON.stringify(session.body).includes(SENTINEL), false, "Session detail carries no transcript entry");
  assert.equal(JSON.stringify(session.body).includes("synthetic system prompt"), false);
  assert.equal((session.body as Record<string, unknown>).entries, undefined);

  const routes = [
    "/api/health",
    "/api/sessions",
    `/api/sessions/${seeded.id}`,
    "/api/environments",
    "/api/providers",
    "/api/skills",
    "/api/secrets",
    "/api/settings",
    "/api/sessions?limit=100000",
  ];
  for (const route of routes) {
    const response = await getJson(`${daemon.url}${route}`, daemon.token);
    assert.equal(response.status, 200, `${route} answers`);
    const text = JSON.stringify(response.body);
    assert.equal(text.includes(SENTINEL), false, `${route} must not carry transcript content`);
    assert.ok(
      (text.match(/"seq":/g) ?? []).length <= MAX_TRANSCRIPT_PAGE,
      `${route} must not embed transcript entries`,
    );
  }
  // The transcript route itself is the only place the sentinel lives — and it
  // is served page by page: a huge limit stops at 500 entries.
  const capped = await getJson(transcriptUrl("?after=0&limit=100000"), daemon.token);
  assert.equal(JSON.stringify(capped.body).includes(SENTINEL), false, "entry 1000 is not in the first 500");
  const aroundSentinel = await getJson(transcriptUrl("?after=900&limit=200"), daemon.token);
  const aroundText = JSON.stringify(aroundSentinel.body);
  assert.equal(aroundText.includes(SENTINEL), true, "the page holding entry 1000 has it");
  assert.equal((aroundText.match(/SENTINEL-10b0e5/g) ?? []).length, 1, "and exactly once");
  assert.ok((aroundSentinel.body as TranscriptPage).entries.length <= MAX_TRANSCRIPT_PAGE);
});
