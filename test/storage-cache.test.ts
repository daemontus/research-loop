/** Storage measurements are shared and reused, and measured again when a Session is changed. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { FactoryStore } from "../src/daemon/store.ts";
import { StorageService } from "../src/storage/service.ts";

test("a Session's measurement is reused until it is forgotten", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-storage-cache-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "sessions/ses_1/agents/worker/transcript.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "x".repeat(100));
  const storage = new StorageService({ home, store: {} as FactoryStore, isOver: (status) => status === "completed" });
  const row = { id: "ses_1", archived: false, status: "completed" };

  const [first, shared] = await Promise.all([storage.sessionStorage(row), storage.sessionStorage(row)]);
  assert.equal(first.totalBytes, 100);
  assert.deepEqual(shared, first, "requests that arrive together share one walk");
  fs.appendFileSync(file, "y".repeat(50));
  assert.equal((await storage.sessionStorage(row)).totalBytes, 100, "reused");
  storage.forget("ses_1");
  const again = await storage.sessionStorage(row);
  assert.equal(again.totalBytes, 150);
  assert.ok(Date.parse(again.measuredAt) >= Date.parse(first.measuredAt));
});
