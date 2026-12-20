/**
 * The Factory's SQLite store: it lives in the data directory, migrates itself
 * and holds configuration records that match the shared typebox schema.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { SCHEMA_VERSION, FactoryStore } from "../src/daemon/store.ts";
import { ConfigRecord } from "../src/schema.ts";
import { resolvePaths } from "../src/daemon/paths.ts";

function tempHome(t: { after: (fn: () => void) => void }): string {
  const root = process.env.PAT_A_MAT_TEST_HOME_ROOT;
  const parent = root !== undefined && root.trim() !== "" ? root : os.tmpdir();
  const home = fs.mkdtempSync(path.join(parent, "pat-a-mat-store-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test("opening the store creates factory.db in the data directory and migrates it", (t) => {
  const home = tempHome(t);
  const paths = resolvePaths(home);
  assert.equal(paths.database, path.join(home, "factory.db"));

  const store = new FactoryStore(paths.database);
  assert.equal(store.schemaVersion(), SCHEMA_VERSION);
  assert.ok(store.getMeta("createdAt") !== null, "the store records when it was created");
  store.close();

  assert.ok(fs.existsSync(paths.database));
  const reopened = new FactoryStore(paths.database);
  assert.equal(reopened.schemaVersion(), SCHEMA_VERSION);
  reopened.close();
});

test("configuration records round-trip and match the shared schema", (t) => {
  const home = tempHome(t);
  const store = new FactoryStore(resolvePaths(home).database);
  t.after(() => store.close());

  assert.deepEqual(store.listSettings(), []);
  assert.equal(store.getSetting("factory.version"), null);

  const written = store.setSetting("factory.version", JSON.stringify({ version: "0.1.0" }));
  assert.ok(Value.Check(ConfigRecord, written), "the stored record matches the ConfigRecord schema");

  const read = store.getSetting("factory.version");
  assert.deepEqual(read, written);
  assert.deepEqual(JSON.parse(read?.value ?? "null"), { version: "0.1.0" });

  store.setSetting("factory.version", JSON.stringify({ version: "0.2.0" }));
  assert.deepEqual(JSON.parse(store.getSetting("factory.version")?.value ?? "null"), { version: "0.2.0" });
  assert.equal(store.listSettings().length, 1, "a record is updated, not duplicated");
});

test("an empty key is refused", (t) => {
  const home = tempHome(t);
  const store = new FactoryStore(resolvePaths(home).database);
  t.after(() => store.close());

  assert.throws(() => store.setSetting("", JSON.stringify({})), /invalid configuration record/);
});
