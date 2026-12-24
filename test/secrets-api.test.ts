/**
 * Seam 1: the named Secrets through the daemon API.
 *
 * A Secret is created, listed, given a new value and deleted; **no response
 * ever carries its value**, and nothing but the owner-only secrets file does —
 * not SQLite, not a Session record, not a launch request. A launch that names
 * a Secret which is not there is a `400 unknown_secret` that creates nothing,
 * and a launch that grants Secrets records their names on the Session.
 *
 * No Podman here: the Session this file launches fails its first model request
 * on purpose (a scripted error turn), so no Container is ever created.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { ApiError, Secret as SecretSchema, SecretListResponse, type Secret } from "../src/schema.ts";
import {
  getJson,
  postJson,
  putJson,
  sendMethod,
  startDaemonProcess,
  waitFor,
} from "./helpers/daemon.ts";
import { sessionOf, writeScript } from "./helpers/session.ts";

const VALUE = "sk-live-OPENALEX-0123456789";
const ROTATED = "sk-live-ROTATED-9876543210";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function expectError(
  response: { status: number; body: unknown },
  status: number,
  code: string,
): Promise<string> {
  assert.equal(response.status, status, `expected ${status} ${code}: ${JSON.stringify(response.body)}`);
  assert.ok(Value.Check(ApiError, response.body), `every failure is an ApiError body: ${JSON.stringify(response.body)}`);
  const error = (response.body as ApiError).error;
  assert.equal(error.code, code);
  return error.message;
}

/** Every file under `dir` that holds `value`, leaving out the secrets file and named subtrees. */
function filesHolding(dir: string, value: string, skip: (relative: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const relative = path.relative(dir, full);
      if (skip(relative)) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.isFile() && fs.readFileSync(full).includes(value)) found.push(relative);
    }
  };
  walk(dir);
  return found;
}

/** The secrets file is the one place a value may live; the Sandbox is the Agent's own. */
function skipForSweep(relative: string): boolean {
  if (relative === "secrets.json") return true;
  // A value an Agent copied into its Sandbox stays in the Sandbox (ticket 09's
  // documented residual channel); the Sandbox is covered by the e2e test.
  return /(^|\/)(sandbox|exports)(\/|$)/.test(relative);
}

test("named Secrets: create, list, replace and delete, and no response ever carries a value", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const base = `${daemon.url}/api/secrets`;

  assert.deepEqual((await getJson(base, daemon.token)).body, { secrets: [] }, "an empty Factory lists no Secrets");

  // Create.
  const created = await postJson(base, daemon.token, { name: "OPENALEX_KEY", value: VALUE });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(Value.Check(SecretSchema, created.body), JSON.stringify(created.body));
  const secret = created.body as Secret;
  assert.equal(secret.name, "OPENALEX_KEY");
  assert.equal(secret.envVar, "OPENALEX_KEY", "the name is the environment variable");
  assert.ok(secret.createdAt !== null && secret.updatedAt !== null);
  assert.equal(created.headers.get("location"), "/api/secrets/OPENALEX_KEY");
  assert.equal(JSON.stringify(created.body).includes(VALUE), false, "the answer holds no value");

  // The value is in the owner-only secrets file under `secret/<NAME>`.
  const secretsFile = path.join(daemon.home, "secrets.json");
  const stored = JSON.parse(fs.readFileSync(secretsFile, "utf8")) as { secrets: Record<string, string> };
  assert.equal(stored.secrets["secret/OPENALEX_KEY"], VALUE);
  assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600, "the secrets file is owner-only");

  // List and get: metadata only.
  const listed = await getJson(base, daemon.token);
  assert.equal(listed.status, 200);
  assert.ok(Value.Check(SecretListResponse, listed.body), JSON.stringify(listed.body));
  assert.deepEqual((listed.body as SecretListResponse).secrets, [secret]);
  const one = await getJson(`${base}/OPENALEX_KEY`, daemon.token);
  assert.equal(one.status, 200);
  assert.deepEqual(one.body, secret);

  // A second name, then replace the first value.
  const second = await postJson(base, daemon.token, { name: "GITHUB_TOKEN", value: "ghp_SECOND-VALUE-0123456789" });
  assert.equal(second.status, 201);
  const replaced = await putJson(`${base}/OPENALEX_KEY`, daemon.token, { value: ROTATED });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  const rotated = replaced.body as Secret;
  assert.equal(rotated.createdAt, secret.createdAt, "createdAt stays");
  assert.notEqual(rotated.updatedAt, secret.updatedAt, "updatedAt moves");
  assert.equal(JSON.stringify(replaced.body).includes(ROTATED), false, "the answer holds no value");
  const afterReplace = JSON.parse(fs.readFileSync(secretsFile, "utf8")) as { secrets: Record<string, string> };
  assert.equal(afterReplace.secrets["secret/OPENALEX_KEY"], ROTATED, "the new value replaced the old one");
  assert.equal(fs.readFileSync(secretsFile, "utf8").includes(VALUE), false, "and the old value is gone");

  // Delete.
  const deleted = await sendMethod(`${base}/GITHUB_TOKEN`, daemon.token, "DELETE");
  assert.equal(deleted.status, 204);
  assert.equal(deleted.body, "", "a delete answers with no body");
  assert.deepEqual(
    (await getJson(base, daemon.token)).body,
    { secrets: [rotated] },
    "only the deleted name is gone from the list",
  );

  // Nothing but the secrets file holds a value: not SQLite (with its WAL), not a log.
  for (const value of [VALUE, ROTATED]) {
    assert.deepEqual(filesHolding(daemon.home, value, skipForSweep), [], `nothing in the data dir holds ${value}`);
  }
  assert.equal(daemon.output().includes(VALUE), false, "the daemon's own output holds no value");
  assert.equal(daemon.output().includes(ROTATED), false, "the daemon's own output holds no value");

  // Every error body is free of the value too.
  const bodies = [
    await postJson(base, daemon.token, { name: "OPENALEX_KEY", value: "another-value-1234567" }),
    await postJson(base, daemon.token, { name: "SHORT", value: "abc" }),
    await postJson(base, daemon.token, { name: "PATH", value: VALUE }),
    await putJson(`${base}/NOPE`, daemon.token, { value: VALUE }),
    await sendMethod(`${base}/NOPE`, daemon.token, "DELETE"),
  ];
  const message = await expectError(bodies[0] as { status: number; body: unknown }, 409, "already_exists");
  assert.match(message, /PUT \/api\/secrets\/OPENALEX_KEY/);
  assert.match(await expectError(bodies[1] as { status: number; body: unknown }, 400, "invalid_secret"), /at least 8/);
  assert.match(await expectError(bodies[2] as { status: number; body: unknown }, 400, "invalid_secret"), /reserved/);
  assert.match(await expectError(bodies[3] as { status: number; body: unknown }, 404, "not_found"), /no Secret named "NOPE"/);
  await expectError(bodies[4] as { status: number; body: unknown }, 404, "not_found");
  for (const response of bodies) {
    assert.equal(JSON.stringify(response.body).includes(VALUE), false, "an error body holds no value");
    assert.equal(JSON.stringify(response.body).includes("another-value"), false, "an error body holds no value");
  }

  // Request validation: a malformed name, a missing value, an unknown field, a wrong method.
  await expectError(await postJson(base, daemon.token, { name: "with-dash", value: VALUE }), 400, "invalid_request");
  await expectError(await postJson(base, daemon.token, { name: "OK_NAME" }), 400, "invalid_request");
  await expectError(
    await postJson(base, daemon.token, { name: "OK_NAME", value: VALUE, note: "extra" }),
    400,
    "invalid_request",
  );
  await expectError(await putJson(`${base}/OPENALEX_KEY`, daemon.token, {}), 400, "invalid_request");
  await expectError(await sendMethod(base, daemon.token, "DELETE"), 405, "method_not_allowed");
  await expectError(await sendMethod(`${base}/OPENALEX_KEY`, daemon.token, "POST"), 405, "method_not_allowed");
  await expectError(await getJson(`${base}/OPENALEX_KEY/extra`, daemon.token), 404, "not_found");
  // A Provider key is not a named Secret, and a named Secret is not a Provider key.
  assert.deepEqual((await getJson(`${base}/faux`, daemon.token)).status, 404);
});

test("a launch grants Secrets by name, refuses an unknown name before creating anything, and stores no value", async (t) => {
  const dir = tempDir(t, "pat-a-mat-secret-launch-");
  // Every faux turn of the worker is an error: the Session pauses at its first
  // request, so no Container is ever created and no Podman is needed here.
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ stopReason: "error", errorMessage: "the model is unavailable" }],
      reviewer: [{ stopReason: "error", errorMessage: "the model is unavailable" }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  await postJson(`${daemon.url}/api/secrets`, daemon.token, { name: "OPENALEX_KEY", value: VALUE });
  await postJson(`${daemon.url}/api/secrets`, daemon.token, { name: "GITHUB_TOKEN", value: "ghp_SECOND-VALUE-0123456789" });

  // An unknown Secret name is a 400 and leaves no Session, no Sandbox and no
  // directory behind.
  const refused = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "use a Secret that is not there",
    model: "faux/m1",
    secrets: ["OPENALEX_KEY", "NOT_A_SECRET"],
  });
  const message = await expectError(refused, 400, "unknown_secret");
  assert.match(message, /NOT_A_SECRET/);
  assert.match(message, /POST \/api\/secrets/);
  const sessionsDir = path.join(daemon.home, "sessions");
  const afterRefusal = fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir) : [];
  assert.deepEqual(afterRefusal, [], "a refused launch creates no Session directory");
  assert.deepEqual((await getJson(`${daemon.url}/api/sessions`, daemon.token)).body, { sessions: [] });
  // A malformed name is a schema error, not a grant.
  await expectError(
    await postJson(`${daemon.url}/api/sessions`, daemon.token, {
      prompt: "p",
      model: "faux/m1",
      secrets: ["not a name"],
    }),
    400,
    "invalid_request",
  );

  // A grant is recorded as names on the Session — duplicate names count once.
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "use the granted Secret",
    model: "faux/m1",
    autoApproveFinal: true,
    secrets: ["OPENALEX_KEY", "GITHUB_TOKEN", "OPENALEX_KEY"],
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.deepEqual(session.secrets, ["OPENALEX_KEY", "GITHUB_TOKEN"], "the names, in the order asked for");

  const settled = await waitFor("the Session to fail its request", async () => {
    const { body } = await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token);
    const current = sessionOf(body);
    return current.pauseReason === "provider_unavailable" ? current : null;
  });
  assert.match(settled.pauseDetail ?? "", /the model is unavailable/);
  assert.deepEqual(settled.secrets, ["OPENALEX_KEY", "GITHUB_TOKEN"], "the Session detail lists the grants by name");

  // The Session page of the API, its transcript and the log carry names, never values.
  const transcript = await getJson(
    `${daemon.url}/api/sessions/${session.id}/agents/worker/transcript?after=0&limit=100`,
    daemon.token,
  );
  assert.equal(transcript.status, 200);
  for (const body of [JSON.stringify(launched.body), JSON.stringify(settled), JSON.stringify(transcript.body)]) {
    assert.equal(body.includes(VALUE), false);
    assert.equal(body.includes("ghp_SECOND-VALUE"), false);
  }
  assert.equal(daemon.output().includes(VALUE), false, "the daemon log holds no value");
  assert.deepEqual(filesHolding(daemon.home, VALUE, skipForSweep), [], "only the secrets file holds the value");
  assert.deepEqual(
    filesHolding(daemon.home, "ghp_SECOND-VALUE-0123456789", skipForSweep),
    [],
    "only the secrets file holds the value",
  );
  // SQLite (WAL included) holds the granted names and no value at all.
  let sqliteHoldsTheName = false;
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = path.join(daemon.home, `factory.db${suffix}`);
    if (!fs.existsSync(file)) continue;
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.includes(VALUE), false, `factory.db${suffix} holds no value`);
    assert.equal(bytes.includes("ghp_SECOND-VALUE"), false, `factory.db${suffix} holds no value`);
    if (bytes.includes("OPENALEX_KEY")) sqliteHoldsTheName = true;
  }
  assert.equal(sqliteHoldsTheName, true, "the Session row keeps the granted name");
});
