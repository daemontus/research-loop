/** How the transcript page merges what it reads over REST with what arrives live. */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { TranscriptEntry } from "../src/schema.ts";
import { appendEntries } from "../web/src/transcript-entries.ts";

const entries = (...seqs: number[]): TranscriptEntry[] => seqs.map((seq) => ({ seq }) as unknown as TranscriptEntry);
const seqs = (list: TranscriptEntry[]): number[] => list.map((entry) => entry.seq);

test("a page of newer entries is added in order", () => {
  assert.deepEqual(seqs(appendEntries(entries(1, 2), entries(3, 4))), [1, 2, 3, 4]);
});

test("entries that arrived live while the page was read are not added twice", () => {
  // The page was asked for after 2; 3 arrived live before the answer (3, 4) did.
  assert.deepEqual(seqs(appendEntries(entries(1, 2, 3), entries(3, 4))), [1, 2, 3, 4]);
  // Two catch-ups in flight at once bring the same page.
  assert.deepEqual(seqs(appendEntries(entries(1, 2, 3, 4), entries(3, 4))), [1, 2, 3, 4]);
});

test("a page with nothing new keeps the list as it is", () => {
  const held = entries(1, 2);
  assert.equal(appendEntries(held, entries(1, 2)), held);
});
