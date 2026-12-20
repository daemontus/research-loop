/**
 * The owner-only secrets file. Ticket 05 stores Provider API keys in it;
 * ticket 09 reuses the same store for the named Secrets an Operator grants to
 * a Session, which is why the file is a plain named key/value map.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  SecretFile,
  SecretsFileError,
  keyIsMasked,
  maskKey,
  namedSecretName,
  providerKeyName,
} from "../src/secrets/secrets-file.ts";

function tempDir(t: { after: (fn: () => void) => void }): string {
  const root = process.env.PAT_A_MAT_TEST_HOME_ROOT;
  const parent = root !== undefined && root.trim() !== "" ? root : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(parent, "pat-a-mat-secrets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the secrets file is created with mode 0600 and round-trips names and values", (t) => {
  const dir = tempDir(t);
  const file = new SecretFile(path.join(dir, "secrets.json"));

  // Nothing yet: no file, no secrets, and reading does not create one.
  assert.deepEqual(file.names(), []);
  assert.equal(file.get("provider/anthropic"), null);
  assert.equal(file.mode(), null);
  assert.equal(fs.existsSync(path.join(dir, "secrets.json")), false);

  file.set("provider/anthropic", "sk-ant-api03-0123456789abcdef");
  assert.equal(file.mode(), 0o600, "the file is readable by its owner only");
  assert.equal(fs.statSync(path.join(dir, "secrets.json")).mode & 0o777, 0o600);
  assert.equal(file.get("provider/anthropic"), "sk-ant-api03-0123456789abcdef");
  assert.equal(file.has("provider/anthropic"), true);
  assert.deepEqual(file.names(), ["provider/anthropic"]);

  // Ticket 09's named Secrets live in the same file, under their own names.
  file.set(namedSecretName("OPENALEX_KEY"), "openalex-key-value");
  assert.deepEqual(file.names(), ["provider/anthropic", "secret/OPENALEX_KEY"]);
  assert.equal(file.get(namedSecretName("OPENALEX_KEY")), "openalex-key-value");

  // Updating a secret keeps the others and leaves no temporary file behind.
  file.set(providerKeyName("anthropic"), "sk-ant-api03-rotated-987654321");
  assert.equal(file.get(providerKeyName("anthropic")), "sk-ant-api03-rotated-987654321");
  assert.equal(file.get(namedSecretName("OPENALEX_KEY")), "openalex-key-value");
  assert.deepEqual(fs.readdirSync(dir), ["secrets.json"], "the write is atomic: no temp file is left");

  file.delete(providerKeyName("anthropic"));
  assert.equal(file.get(providerKeyName("anthropic")), null);
  file.delete("nothing/here");
  assert.deepEqual(file.names(), ["secret/OPENALEX_KEY"]);
  assert.equal(file.mode(), 0o600);
});

test("a secrets file that is not one is reported, never silently replaced", (t) => {
  const dir = tempDir(t);
  const bad = path.join(dir, "secrets.json");
  fs.writeFileSync(bad, "{ not json");
  const file = new SecretFile(bad);
  assert.throws(() => file.get("provider/x"), (error: unknown) => error instanceof SecretsFileError);
  assert.equal(fs.readFileSync(bad, "utf8"), "{ not json", "the broken file is left for the Operator to fix");

  fs.writeFileSync(bad, JSON.stringify({ version: 1, secrets: { "provider/x": 42 } }));
  assert.throws(() => file.names(), /is not a string/);
  fs.writeFileSync(bad, JSON.stringify({ version: 1, secrets: [] }));
  assert.throws(() => file.names(), /no "secrets" object/);
});

test("a key is masked to its last four characters, and short keys reveal nothing", () => {
  const key = "sk-ant-api03-abcdefghijklmnop";
  const mask = maskKey(key);
  assert.equal(mask, "••••mnop");
  assert.ok(keyIsMasked(key, mask), "the mask does not contain the key");
  assert.ok(!mask.includes("abcdefghij"), "no more than four characters survive");

  // A short key could be handed back whole by a last-4 rule: it is not.
  for (const short of ["abc", "abcd", "abcde", "1234567"]) {
    assert.equal(maskKey(short), "••••");
    assert.equal(maskKey(short).includes(short), false, short);
  }
  assert.equal(maskKey("12345678"), "••••5678", "eight characters is enough to hide half of it");
});
