/**
 * The pure parts of ticket 09: Secret name and value validation, the redactor
 * (literal replacement, the marker, the truncation-safe tail), and the
 * SecretsService over a real secrets file and SQLite store.
 *
 * No daemon and no Podman here: the API is `secrets-api.test.ts`, the
 * end-to-end redaction `secrets-e2e.test.ts`, and the browser
 * `dashboard-secrets.test.ts`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FactoryStore } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { Redactor, redactionMarker } from "../src/secrets/redact.ts";
import { namedSecretName, SecretFile } from "../src/secrets/secrets-file.ts";
import {
  MAX_SECRET_VALUE_LENGTH,
  MIN_SECRET_VALUE_LENGTH,
  SECRET_NAME_PATTERN,
  secretNameProblem,
  secretValueProblem,
  SecretsService,
} from "../src/secrets/service.ts";
import { truncateMiddle } from "../src/tools/output.ts";

const VALUE = "sk-live-OPENALEX-0123456789";
const OTHER = "ghp_OTHERTOKEN_9876543210";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a Secret name is an environment variable name, and the Factory's own are refused", () => {
  for (const good of ["OPENALEX_KEY", "X", "_private", "a1", "GITHUB_TOKEN"]) {
    assert.equal(secretNameProblem(good), null, `${good} is a valid Secret name`);
    assert.ok(SECRET_NAME_PATTERN.test(good));
  }
  for (const bad of ["", "1abc", "with-dash", "with space", "a.b", "a\nb", "x".repeat(65), "KEY=VALUE", "$KEY"]) {
    assert.notEqual(secretNameProblem(bad), null, `${JSON.stringify(bad)} is not a Secret name`);
  }
  for (const reserved of ["PATH", "HOME", "TERM", "HOSTNAME", "container", "LD_PRELOAD", "CONTAINER_HOST"]) {
    const problem = secretNameProblem(reserved);
    assert.match(problem ?? "", /reserved/, `${reserved} is reserved`);
  }
  assert.match(secretNameProblem("PAT_A_MAT_TOKEN") ?? "", /reserved for the Factory/);
});

test("a Secret value must be at least 8 characters and hold no control characters", () => {
  assert.equal(secretValueProblem(VALUE), null);
  // A short value would redact every occurrence of its characters in all tool
  // output, so it is refused rather than stored: the behaviour is explicit.
  for (const short of ["a", "ab", "1234567", ""]) {
    const problem = secretValueProblem(short);
    assert.match(problem ?? "", new RegExp(`at least ${MIN_SECRET_VALUE_LENGTH} characters`), JSON.stringify(short));
  }
  assert.equal(secretValueProblem("12345678"), null, "exactly the minimum is accepted");
  assert.equal(secretValueProblem("x".repeat(MAX_SECRET_VALUE_LENGTH)), null);
  assert.match(secretValueProblem("x".repeat(MAX_SECRET_VALUE_LENGTH + 1)) ?? "", /at most/);
  for (const control of ["has\nnewline", "has\ta\ttab", "has\u0000a\u0000nul", "has\rreturn"]) {
    assert.match(secretValueProblem(control) ?? "", /control characters/, JSON.stringify(control));
  }
});

test("the redactor replaces every literal occurrence with a marker that holds the name, not the value", () => {
  const redact = new Redactor([{ name: "OPENALEX_KEY", value: VALUE }]);
  assert.equal(redact.active, true);
  assert.equal(redactionMarker("OPENALEX_KEY"), "[REDACTED:OPENALEX_KEY]");
  assert.equal(redact.text(`the key is ${VALUE}.`), "the key is [REDACTED:OPENALEX_KEY].");
  // Several occurrences, on several lines.
  assert.equal(
    redact.text(`line1: ${VALUE}\nline2: nothing\nline3: ${VALUE} and ${VALUE}`),
    "line1: [REDACTED:OPENALEX_KEY]\nline2: nothing\nline3: [REDACTED:OPENALEX_KEY] and [REDACTED:OPENALEX_KEY]",
  );
  // The marker never carries the value, and redacting twice changes nothing.
  const once = redact.text(VALUE);
  assert.equal(once, "[REDACTED:OPENALEX_KEY]");
  assert.ok(!once.includes(VALUE));
  assert.equal(redact.text(once), once);
  // Unrelated text is untouched, and the match is case-sensitive.
  assert.equal(redact.text("ordinary output"), "ordinary output");
  assert.equal(redact.text(VALUE.toLowerCase()), VALUE.toLowerCase(), "the match is the literal value");
  assert.equal(Redactor.none.active, false);
  assert.equal(Redactor.none.text(VALUE), VALUE);
});

test("a longer value is replaced whole, and two Secrets with one value name the first", () => {
  const redact = new Redactor([
    { name: "SHORT", value: "sk-live-SHORT" },
    { name: "LONG", value: "sk-live-SHORTER-LONGER" },
  ]);
  assert.equal(redact.text("x sk-live-SHORTER-LONGER y"), "x [REDACTED:LONG] y");
  assert.equal(redact.text("x sk-live-SHORT y"), "x [REDACTED:SHORT] y");

  const same = new Redactor([
    { name: "ZEBRA", value: VALUE },
    { name: "ALPHA", value: VALUE },
  ]);
  assert.equal(same.text(VALUE), "[REDACTED:ALPHA]", "the first name alphabetically is the one named");
  assert.equal(same.values.length, 1);
});

test("redaction happens before truncation, and a capped value cannot survive as a fragment", () => {
  // A value straddling the point where `truncateMiddle` would cut: redacting
  // first leaves the marker, never half a value.
  const redact = new Redactor([{ name: "OPENALEX_KEY", value: VALUE }]);
  const head = "a".repeat(11900);
  const raw = `${head}${VALUE}${"b".repeat(30000)}`;
  const redacted = truncateMiddle(redact.text(raw));
  assert.ok(redacted.includes("[REDACTED:OPENALEX_KEY]"), "the whole marker is inside the kept head");
  assert.ok(!redacted.includes(VALUE), "no value in the truncated result");
  assert.ok(!redacted.includes(VALUE.slice(0, 8)), "no fragment of the value either");
  // Had the raw text been cut first, its first line would have kept the head
  // of the value — this is what the redaction order prevents.
  assert.ok(truncateMiddle(raw).includes(VALUE.slice(0, 8)));

  // The runtime's own byte cap: the cap cuts the output, so the value is at
  // its very end and only a fragment of it is left. The last maxLength-1
  // characters are dropped as well, so no fragment survives.
  const capped = redact.capped(`${"y".repeat(30)}${VALUE.slice(0, 12)}`);
  assert.equal(capped, "y".repeat(30 + 12 - (VALUE.length - 1)), "the fragment is gone");
  assert.ok(!capped.includes(VALUE.slice(0, 8)), JSON.stringify(capped));
  assert.equal(redact.capped("short"), "", "a string shorter than the value keeps nothing");
  assert.equal(redact.capped("a".repeat(100)), "a".repeat(100 - (VALUE.length - 1)));
  assert.equal(redact.capped(VALUE), "", "a complete value is replaced, then the whole marker is dropped");
  // A value that fits inside the kept part is replaced as usual.
  const inside = redact.capped(`head ${VALUE} ${"z".repeat(40)}`);
  assert.equal(inside, `head [REDACTED:OPENALEX_KEY] ${"z".repeat(40 - (VALUE.length - 1))}`);
});

test("the redactor walks a message and copies it instead of changing it", () => {
  const redact = new Redactor([{ name: "OPENALEX_KEY", value: VALUE }]);
  const message = {
    role: "toolResult",
    content: [{ type: "text", text: `out: ${VALUE}` }],
    timestamp: 1234,
  };
  const deep = redact.deep(message);
  assert.equal(deep.content[0]?.text, "out: [REDACTED:OPENALEX_KEY]");
  assert.equal(message.content[0]?.text, `out: ${VALUE}`, "the input is untouched");
  assert.equal(Redactor.none.deep(message), message, "with nothing to redact the very object comes back");
});

test("the SecretsService stores values in the owner-only secrets file and metadata in SQLite, never the value", async (t) => {
  const dir = tempDir(t, "pat-a-mat-secrets-service-");
  const file = new SecretFile(path.join(dir, "secrets.json"));
  const store = new FactoryStore(path.join(dir, "factory.db"));
  t.after(() => store.close());
  const service = new SecretsService({ secrets: file, store });

  assert.deepEqual(service.list(), [], "an empty store lists nothing");
  const created = service.create({ name: "OPENALEX_KEY", value: VALUE });
  assert.deepEqual(created.name, "OPENALEX_KEY");
  assert.equal(created.envVar, "OPENALEX_KEY");
  assert.ok(created.createdAt !== null && created.updatedAt !== null);
  assert.ok(!JSON.stringify(created).includes(VALUE), "the record carries no value");

  // The value is in the secrets file, under `secret/<NAME>`, mode 0600.
  const contents = JSON.parse(fs.readFileSync(path.join(dir, "secrets.json"), "utf8")) as {
    secrets: Record<string, string>;
  };
  assert.equal(contents.secrets[namedSecretName("OPENALEX_KEY")], VALUE);
  assert.equal(file.mode(), 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

  // Nothing in SQLite holds the value — not the metadata, not the file.
  for (const suffix of ["", "-wal", "-shm"]) {
    const dbFile = path.join(dir, `factory.db${suffix}`);
    if (!fs.existsSync(dbFile)) continue;
    assert.equal(fs.readFileSync(dbFile).includes(VALUE), false, `factory.db${suffix} holds no value`);
  }
  assert.deepEqual(store.listSecretMeta().map((row) => row.name), ["OPENALEX_KEY"]);

  // A second name is a duplicate, and the message says how to replace it.
  assert.throws(
    () => service.create({ name: "OPENALEX_KEY", value: OTHER }),
    (error: unknown) => error instanceof FactoryError && error.status === 409 && error.code === "already_exists",
  );
  // Short and reserved values are refused with a 400 that says why.
  for (const bad of [
    { name: "SHORT", value: "abc" },
    { name: "PATH", value: VALUE },
    { name: "WITH VALUE", value: VALUE },
  ]) {
    assert.throws(
      () => service.create(bad),
      (error: unknown) => error instanceof FactoryError && error.status === 400 && error.code === "invalid_secret",
      JSON.stringify(bad),
    );
  }

  // Replacing a value keeps createdAt and moves updatedAt. The timestamps have
  // millisecond resolution, so the replace waits for the clock to tick: on a
  // quiet host the create and the replace otherwise land in the same
  // millisecond and `updatedAt` cannot move.
  await new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
  const replaced = service.setValue("OPENALEX_KEY", OTHER);
  assert.equal(replaced.createdAt, created.createdAt);
  assert.notEqual(replaced.updatedAt, created.updatedAt);
  assert.equal(service.values(["OPENALEX_KEY"])[0]?.value, OTHER);
  assert.throws(
    () => service.setValue("NOPE", VALUE),
    (error: unknown) => error instanceof FactoryError && error.status === 404 && error.code === "not_found",
  );
  assert.throws(
    () => service.setValue("OPENALEX_KEY", "short"),
    (error: unknown) => error instanceof FactoryError && error.status === 400 && error.code === "invalid_secret",
  );

  // Provider keys live in the same file and are not named Secrets.
  file.set("provider/anthropic", "sk-ant-api03-provider-key-1234");
  assert.deepEqual(service.names(), ["OPENALEX_KEY"], "a Provider key is not a Secret");
  assert.deepEqual(service.allValues().map((entry) => entry.name), ["OPENALEX_KEY"]);

  // Redaction helpers.
  assert.equal(service.redactorFor(["OPENALEX_KEY"]).text(`v=${OTHER}`), "v=[REDACTED:OPENALEX_KEY]");
  assert.equal(service.redactorFor(["MISSING"]).active, false, "a name with no Secret has nothing to redact");
  assert.equal(service.redactAll(`log line ${OTHER} end`), "log line [REDACTED:OPENALEX_KEY] end");
  assert.equal(service.redactorFor(["OPENALEX_KEY"]).text("sk-ant-api03-provider-key-1234").includes("REDACTED"), false);

  // requireGranted: dedupes, keeps the order, refuses unknown names with a 400.
  assert.deepEqual(service.requireGranted(["OPENALEX_KEY", "OPENALEX_KEY"]), ["OPENALEX_KEY"]);
  assert.deepEqual(service.requireGranted([]), []);
  assert.throws(
    () => service.requireGranted(["OPENALEX_KEY", "NOPE"]),
    (error: unknown) => error instanceof FactoryError && error.status === 400 && error.code === "unknown_secret",
  );

  // Deleting removes the value and its metadata; a grant naming it then has no value.
  service.delete("OPENALEX_KEY");
  assert.deepEqual(service.list(), []);
  assert.equal(service.values(["OPENALEX_KEY"]).length, 0, "a deleted Secret leaves no value behind");
  assert.equal(service.redactorFor(["OPENALEX_KEY"]).active, false);
  assert.equal(fs.readFileSync(path.join(dir, "secrets.json"), "utf8").includes(OTHER), false);
  assert.deepEqual(store.listSecretMeta(), []);
  assert.throws(
    () => service.delete("OPENALEX_KEY"),
    (error: unknown) => error instanceof FactoryError && error.status === 404 && error.code === "not_found",
  );
});
