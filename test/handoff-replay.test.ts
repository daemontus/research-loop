/**
 * Rebuilding a handoff's fresh context from the transcript alone (ticket 29;
 * ADR-0012).
 *
 * `replayedEntries` is what `Factory.#openAgent` hands the `AgentRuntime` as
 * `history`, so it decides what a recovered Agent's model context is. These
 * tests are the boundary rule on its own: no daemon, no Factory, no Podman —
 * just transcript entries. They are the same rule the Factory-level and
 * end-to-end recovery tests check from the other side.
 *
 * The rule: a transcript with no handoff replays in full; with a handoff, the
 * bootstrap (everything before the first assistant entry, or before the first
 * handoff entry) plus the **last** handoff's three entries plus everything
 * after them. The pre-handoff history stays in the file and out of the replay,
 * and a second handoff replaces the first one's fresh context.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { TranscriptEntry } from "../src/schema.ts";
import { findHandoffBoundary, replayedEntries } from "../src/sessions/handoff-replay.ts";

/** One transcript entry; only the fields the rule reads matter. */
function entry(
  seq: number,
  role: TranscriptEntry["role"],
  extra: Partial<TranscriptEntry> = {},
): TranscriptEntry {
  return {
    seq,
    id: `e${seq}`,
    at: "2026-05-01T00:00:00.000Z",
    sessionId: "ses_1",
    agentId: "agt_1",
    slot: "worker",
    role,
    source: role === "system" ? "system-prompt" : role === "assistant" ? "agent" : "factory",
    message: { role, content: [{ type: "text", text: `message ${seq}` }], timestamp: seq },
    ...extra,
  } as TranscriptEntry;
}

/** The three entries a handoff inserts, marked with its id. */
function handoffGroup(startSeq: number, handoffId: string): TranscriptEntry[] {
  return [
    entry(startSeq, "user", { purpose: "handoff-note", handoffId }),
    entry(startSeq + 1, "user", { purpose: "handoff-state", handoffId }),
    entry(startSeq + 2, "user", { purpose: "handoff-continue", handoffId }),
  ];
}

const seqs = (entries: readonly TranscriptEntry[]): number[] => entries.map((item) => item.seq);

test("a transcript with no handoff replays in full, exactly as before ticket 29", () => {
  const entries = [
    entry(1, "system"),
    entry(2, "user", { purpose: "task" }),
    entry(3, "assistant"),
    entry(4, "toolResult"),
    entry(5, "user", { purpose: "nudge" }),
    entry(6, "assistant"),
  ];
  assert.equal(findHandoffBoundary(entries), null);
  assert.deepEqual(seqs(replayedEntries(entries)), [1, 2, 3, 4, 5, 6]);
});

test("one handoff replays the bootstrap, the three handoff entries and everything after them", () => {
  const entries = [
    entry(1, "system"),
    entry(2, "user", { purpose: "task" }),
    entry(3, "assistant"),
    entry(4, "toolResult"),
    entry(5, "assistant"),
    entry(6, "toolResult"),
    ...handoffGroup(7, "cmp_ses_1_worker_1"),
    entry(10, "assistant"),
    entry(11, "toolResult"),
  ];
  const boundary = findHandoffBoundary(entries);
  assert.ok(boundary !== null);
  assert.deepEqual(boundary, { id: "cmp_ses_1_worker_1", start: 6, end: 8, bootstrapEnd: 2 });
  assert.deepEqual(
    seqs(replayedEntries(entries)),
    [1, 2, 7, 8, 9, 10, 11],
    "the bootstrap, the handoff's three entries and every entry after them: 3–6 are out of the replay",
  );
  // The whole transcript is untouched: the dropped entries are still there.
  assert.deepEqual(seqs(entries), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("a second handoff replaces the first fresh context: only the newest group is replayed", () => {
  const entries = [
    entry(1, "system"),
    entry(2, "user", { purpose: "task" }),
    entry(3, "assistant"),
    entry(4, "toolResult"),
    ...handoffGroup(5, "cmp_ses_1_worker_1"),
    entry(8, "assistant"),
    entry(9, "toolResult"),
    ...handoffGroup(10, "cmp_ses_1_worker_2"),
    entry(13, "assistant"),
  ];
  const boundary = findHandoffBoundary(entries);
  assert.deepEqual(boundary, { id: "cmp_ses_1_worker_2", start: 9, end: 11, bootstrapEnd: 2 });
  assert.deepEqual(
    seqs(replayedEntries(entries)),
    [1, 2, 10, 11, 12, 13],
    "the first fresh context (5–7) is out too: the second handoff replaced it",
  );
});

test("the bootstrap stops at the earliest of the first assistant entry and the first handoff entry", () => {
  // A handoff with no assistant entry yet: the bootstrap can only be what came
  // before it (defensive — the strategy never hands off without a history).
  const early = [
    entry(1, "system"),
    entry(2, "user", { purpose: "task" }),
    ...handoffGroup(3, "cmp_ses_1_worker_1"),
    entry(6, "assistant"),
  ];
  assert.deepEqual(findHandoffBoundary(early), { id: "cmp_ses_1_worker_1", start: 2, end: 4, bootstrapEnd: 2 });
  assert.deepEqual(seqs(replayedEntries(early)), [1, 2, 3, 4, 5, 6]);
  // Two operator messages before the first assistant turn are both bootstrap:
  // the rule is "before the first assistant entry", not "the first two".
  const twoOpeners = [
    entry(1, "system"),
    entry(2, "user", { purpose: "task" }),
    entry(3, "user", { source: "operator", purpose: "human" }),
    entry(4, "assistant"),
    entry(5, "toolResult"),
    ...handoffGroup(6, "cmp_ses_1_worker_1"),
    entry(9, "assistant"),
  ];
  assert.deepEqual(findHandoffBoundary(twoOpeners), { id: "cmp_ses_1_worker_1", start: 5, end: 7, bootstrapEnd: 3 });
  assert.deepEqual(seqs(replayedEntries(twoOpeners)), [1, 2, 3, 6, 7, 8, 9]);
});

test("a handoff is found by its id, and the group is the contiguous run carrying it", () => {
  // Only the last handoff entry is inspected: an entry after the group with no
  // handoffId ends nothing, and the group is the entries that carry the id.
  const entries = [
    entry(1, "system"),
    entry(2, "user", { purpose: "task" }),
    entry(3, "assistant"),
    ...handoffGroup(4, "cmp_a"),
    entry(7, "assistant"),
    // A different handoff id further on: the last one wins.
    entry(8, "user", { purpose: "handoff-note", handoffId: "cmp_b" }),
    entry(9, "user", { purpose: "handoff-state", handoffId: "cmp_b" }),
    entry(10, "user", { purpose: "handoff-continue", handoffId: "cmp_b" }),
  ];
  assert.deepEqual(findHandoffBoundary(entries), { id: "cmp_b", start: 7, end: 9, bootstrapEnd: 2 });
  assert.deepEqual(seqs(replayedEntries(entries)), [1, 2, 8, 9, 10]);
});
