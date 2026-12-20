/**
 * Transcripts: append-only JSONL, one stream per Agent, paged by cursor.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { UserMessage } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";

import { TranscriptEntry, TranscriptPage } from "../src/schema.ts";
import {
  TranscriptWriter,
  lastSeq,
  readTranscript,
  scanTranscript,
  transcriptPath,
} from "../src/transcripts/transcript.ts";

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-transcript-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function userMessage(text: string): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1_700_000_000_000 };
}

test("a transcript is appended as one JSONL entry per message, with gapless seq", (t) => {
  const dir = tempDir(t);
  const file = transcriptPath(dir, "ses_1", "worker");
  const writer = new TranscriptWriter(file, { sessionId: "ses_1", agentId: "agt_1", slot: "worker" });

  const first = writer.append({
    source: "system-prompt",
    message: { role: "system", content: "You are the worker.", timestamp: 1 },
  });
  const second = writer.append({ source: "factory", purpose: "task", message: userMessage("do the thing") });
  writer.close();

  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.notEqual(first.id, second.id);
  assert.ok(Date.parse(first.at) > 0, "every entry carries a timestamp");

  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 2, "one line per message");

  const page = readTranscript(file, { agentId: "agt_1", slot: "worker" });
  assert.ok(Value.Check(TranscriptPage, page), "the page matches the shared schema");
  assert.equal(page.total, 2);
  assert.equal(page.entries.length, 2);
  assert.equal(page.nextCursor, null);
  for (const entry of page.entries) {
    assert.ok(Value.Check(TranscriptEntry, entry), `entry matches the shared schema: ${JSON.stringify(entry)}`);
    assert.equal(entry.sessionId, "ses_1");
    assert.equal(entry.agentId, "agt_1");
    assert.equal(entry.slot, "worker");
  }
  assert.equal(page.entries[1]?.role, "user");
  assert.equal(page.entries[1]?.source, "factory");
  assert.equal(page.entries[1]?.purpose, "task");
  assert.deepEqual(
    (page.entries[1]?.message as { content: Array<{ text: string }> }).content[0]?.text,
    "do the thing",
  );
});

test("reopening a transcript appends to it and never rewrites earlier lines", (t) => {
  const dir = tempDir(t);
  const file = transcriptPath(dir, "ses_1", "worker");
  const meta = { sessionId: "ses_1", agentId: "agt_1", slot: "worker" };

  const first = new TranscriptWriter(file, meta);
  first.append({ source: "system-prompt", message: { role: "system", content: "prompt", timestamp: 1 } });
  first.close();
  const afterFirst = fs.readFileSync(file, "utf8");

  assert.equal(lastSeq(file), 1);
  const second = new TranscriptWriter(file, meta);
  second.append({ source: "factory", purpose: "nudge", message: userMessage("nudge") });
  second.close();

  const afterSecond = fs.readFileSync(file, "utf8");
  assert.ok(afterSecond.startsWith(afterFirst), "earlier lines are untouched");
  assert.equal(lastSeq(file), 2);
  assert.equal(readTranscript(file).entries[1]?.seq, 2);
});

test("a page returns entries after a cursor and never the whole transcript at once", (t) => {
  const dir = tempDir(t);
  const file = transcriptPath(dir, "ses_2", "reviewer");
  const writer = new TranscriptWriter(file, { sessionId: "ses_2", agentId: "agt_2", slot: "reviewer" });
  for (let index = 1; index <= 7; index += 1) {
    writer.append({ source: "factory", purpose: "nudge", message: userMessage(`message ${index}`) });
  }
  writer.close();

  const firstPage = readTranscript(file, { after: 0, limit: 3 });
  assert.deepEqual(
    firstPage.entries.map((entry) => entry.seq),
    [1, 2, 3],
  );
  assert.equal(firstPage.nextCursor, "3");
  assert.equal(firstPage.total, 7);

  const secondPage = readTranscript(file, { after: Number(firstPage.nextCursor), limit: 3 });
  assert.deepEqual(
    secondPage.entries.map((entry) => entry.seq),
    [4, 5, 6],
  );
  assert.equal(secondPage.nextCursor, "6");

  const lastPage = readTranscript(file, { after: Number(secondPage.nextCursor), limit: 3 });
  assert.deepEqual(
    lastPage.entries.map((entry) => entry.seq),
    [7],
  );
  assert.equal(lastPage.nextCursor, null, "the end of the transcript has no next page");

  const beyond = readTranscript(file, { after: 99, limit: 3 });
  assert.deepEqual(beyond.entries, []);
  assert.equal(beyond.nextCursor, null);
  assert.equal(beyond.total, 7);
});

test("a half-written last line is a torn append: it is ignored and cut off when the transcript is reopened", (t) => {
  const dir = tempDir(t);
  const file = transcriptPath(dir, "ses_3", "worker");
  const meta = { sessionId: "ses_3", agentId: "agt_3", slot: "worker" };
  const writer = new TranscriptWriter(file, meta);
  writer.append({ source: "system-prompt", message: { role: "system", content: "prompt", timestamp: 1 } });
  writer.append({ source: "factory", purpose: "task", message: userMessage("do it") });
  writer.close();

  // A crash in the middle of an append: the line has no newline and no end.
  const complete = fs.readFileSync(file, "utf8");
  const torn = '{"seq":3,"id":"half","at":"2026-01-01T00:00:00.000Z","sessionId":"ses_3","message":{"role":"assi';
  fs.appendFileSync(file, torn);

  // Reading never fails: the two complete entries are the transcript.
  const scan = scanTranscript(file);
  assert.equal(scan.entries.length, 2);
  assert.equal(scan.torn, true);
  assert.equal(scan.validBytes, Buffer.byteLength(complete));
  const page = readTranscript(file, { agentId: "agt_3", slot: "worker" });
  assert.equal(page.total, 2);
  assert.equal(page.entries.length, 2);
  assert.equal(lastSeq(file), 2);

  // Reopening cuts the half line off and continues the sequence.
  const reopened = new TranscriptWriter(file, meta);
  assert.equal(reopened.repairedTornTail, true);
  assert.equal(reopened.existing.length, 2);
  const next = reopened.append({ source: "factory", purpose: "nudge", message: userMessage("nudge") });
  reopened.close();

  assert.equal(next.seq, 3, "the sequence continues without a gap or a duplicate");
  assert.ok(!fs.readFileSync(file, "utf8").includes("half"), "the half line is gone");
  assert.deepEqual(
    scanTranscript(file).entries.map((entry) => entry.seq),
    [1, 2, 3],
  );
  assert.equal(scanTranscript(file).torn, false);
});

test("reading a transcript that does not exist yet is an empty page", (t) => {
  const dir = tempDir(t);
  const page = readTranscript(path.join(dir, "nope.jsonl"), { agentId: "a", slot: "worker" });
  assert.deepEqual(page.entries, []);
  assert.equal(page.total, 0);
  assert.equal(page.nextCursor, null);
});
