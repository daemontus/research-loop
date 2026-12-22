/**
 * Seam 1: Git identities through the daemon API (ticket 30).
 *
 * A Git identity is a GitHub bot user plus a fine-grained token stored as a
 * named Secret. Nothing the API returns ever carries the token: `tokenSecret`
 * is the Secret's name, `hasToken` says whether it is stored, and the value
 * lives only in the owner-only secrets file. Creating an identity stores the
 * token as a Secret; rotating it replaces the Secret's value; deleting the
 * identity deletes the Secret.
 *
 * No Podman here: nothing in this file launches a Session.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import {
  ApiError,
  GitIdentity as GitIdentitySchema,
  GitIdentityListResponse,
  Secret as SecretSchema,
  type GitIdentity,
} from "../src/schema.ts";
import { getJson, postJson, putJson, sendMethod, startDaemonProcess } from "./helpers/daemon.ts";

const TOKEN = "ghp_T30sentinelIDENTITYtoken0123456789";
const ROTATED = "ghp_T30rotatedTOKEN9876543210abcdef";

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

function secretsFileOf(home: string): Record<string, string> {
  const parsed = JSON.parse(fs.readFileSync(path.join(home, "secrets.json"), "utf8")) as {
    secrets: Record<string, string>;
  };
  return parsed.secrets;
}

test("a Git identity is created with its token in a named Secret, and no response ever carries the token", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const base = `${daemon.url}/api/git-identities`;

  assert.deepEqual((await getJson(base, daemon.token)).body, { identities: [] }, "a fresh Factory has no identities");

  const created = await postJson(base, daemon.token, { login: "pat-a-mat-bot", token: TOKEN });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(Value.Check(GitIdentitySchema, created.body), JSON.stringify(created.body));
  const identity = created.body as GitIdentity;
  assert.equal(identity.id, "pat-a-mat-bot", "the id is the login, slugged, when the request names none");
  assert.equal(identity.login, "pat-a-mat-bot");
  assert.equal(identity.name, "pat-a-mat-bot", "the commit name defaults to the login");
  assert.equal(identity.email, "pat-a-mat-bot@users.noreply.github.com");
  assert.equal(identity.host, "github.com");
  assert.equal(identity.tokenSecret, "GH_TOKEN", "the token lives in the Secret gh reads");
  assert.equal(identity.hasToken, true);
  assert.equal(created.headers.get("location"), "/api/git-identities/pat-a-mat-bot");
  assert.equal(JSON.stringify(created.body).includes(TOKEN), false, "the answer holds no token");

  // The token is a real named Secret, stored in the owner-only secrets file.
  const secret = await getJson(`${daemon.url}/api/secrets/GH_TOKEN`, daemon.token);
  assert.equal(secret.status, 200, JSON.stringify(secret.body));
  assert.ok(Value.Check(SecretSchema, secret.body));
  assert.equal((secret.body as { name: string }).name, "GH_TOKEN");
  assert.equal(JSON.stringify(secret.body).includes(TOKEN), false);
  assert.equal(secretsFileOf(daemon.home)["secret/GH_TOKEN"], TOKEN);
  assert.equal(fs.statSync(path.join(daemon.home, "secrets.json")).mode & 0o777, 0o600);

  // Listing and getting: the same record, still no token.
  const listed = await getJson(base, daemon.token);
  assert.equal(listed.status, 200);
  assert.ok(Value.Check(GitIdentityListResponse, listed.body));
  assert.deepEqual((listed.body as GitIdentityListResponse).identities, [identity]);
  const one = await getJson(`${base}/pat-a-mat-bot`, daemon.token);
  assert.equal(one.status, 200);
  assert.deepEqual(one.body, identity);

  // Nothing in the SQLite database holds the token either.
  const db = path.join(daemon.home, "factory.db");
  for (const file of [db, `${db}-wal`, `${db}-shm`]) {
    if (!fs.existsSync(file)) continue;
    assert.equal(fs.readFileSync(file).includes(TOKEN), false, `${path.basename(file)} holds no token`);
  }
  assert.equal(daemon.output().includes(TOKEN), false, "the daemon log holds no token");
});

test("an identity's token rotates, its record can change, and deleting it removes its Secret", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const base = `${daemon.url}/api/git-identities`;

  const created = await postJson(base, daemon.token, {
    id: "bot",
    login: "Pat-A-Mat-Bot",
    name: "pat-a-mat",
    email: "bot@example.com",
    host: "GitHub.com",
    token: TOKEN,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const identity = created.body as GitIdentity;
  assert.equal(identity.id, "bot");
  assert.equal(identity.login, "Pat-A-Mat-Bot", "the login keeps its case");
  assert.equal(identity.name, "pat-a-mat");
  assert.equal(identity.email, "bot@example.com");
  assert.equal(identity.host, "github.com", "the host is stored lower-cased");

  // The login, name and email change; a token rotates the Secret's value.
  const updated = await putJson(`${base}/bot`, daemon.token, {
    login: "pat-a-mat-bot",
    email: "pat-a-mat-bot@users.noreply.github.com",
    token: ROTATED,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const next = updated.body as GitIdentity;
  assert.equal(next.login, "pat-a-mat-bot");
  assert.equal(next.email, "pat-a-mat-bot@users.noreply.github.com");
  assert.equal(next.name, "pat-a-mat", "the name is kept when the request does not give one");
  assert.equal(next.hasToken, true);
  assert.equal(JSON.stringify(updated.body).includes(ROTATED), false);
  assert.equal(secretsFileOf(daemon.home)["secret/GH_TOKEN"], ROTATED, "the rotation replaced the Secret's value");
  assert.equal(JSON.stringify(next).includes(TOKEN), false);

  // A name that followed the login follows it still when the login changes.
  const derived = await postJson(base, daemon.token, { id: "second", login: "Second-Bot", token: ROTATED, tokenSecret: "SECOND_TOKEN" });
  assert.equal(derived.status, 201, JSON.stringify(derived.body));
  const renamed = await putJson(`${base}/second`, daemon.token, { login: "third-bot" });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal((renamed.body as GitIdentity).name, "third-bot");
  assert.equal((renamed.body as GitIdentity).email, "third-bot@users.noreply.github.com");

  // Deleting removes the identity and the Secret its token lived in.
  const removed = await sendMethod(`${base}/bot`, daemon.token, "DELETE");
  assert.equal(removed.status, 204);
  assert.equal((await getJson(`${base}/bot`, daemon.token)).status, 404);
  assert.equal((await getJson(`${daemon.url}/api/secrets/GH_TOKEN`, daemon.token)).status, 404);
  assert.equal(secretsFileOf(daemon.home)["secret/GH_TOKEN"], undefined);
  // The other identity's Secret is untouched.
  assert.equal(secretsFileOf(daemon.home)["secret/SECOND_TOKEN"], ROTATED);
  assert.equal((await getJson(`${base}/second`, daemon.token)).status, 200);
});

test("an identity refuses a bad login, a short token, a taken id and a Secret another identity owns", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const base = `${daemon.url}/api/git-identities`;

  await expectError(await postJson(base, daemon.token, { login: "-bad-", token: TOKEN }), 400, "invalid_request");
  await expectError(await postJson(base, daemon.token, { login: "bot", token: "short" }), 400, "invalid_secret");
  await expectError(
    await postJson(base, daemon.token, { id: "Bad_Id", login: "bot", token: TOKEN, tokenSecret: "NOT..A..SECRET" }),
    400,
    "invalid_request",
  );

  const first = await postJson(base, daemon.token, { login: "first-bot", token: TOKEN });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  // The same id twice.
  await expectError(await postJson(base, daemon.token, { login: "first-bot", token: TOKEN }), 409, "already_exists");
  // The same token Secret under a second identity.
  await expectError(
    await postJson(base, daemon.token, { login: "second-bot", token: TOKEN }),
    409,
    "already_exists",
  );
  // An identity may name a Secret of its own.
  const other = await postJson(base, daemon.token, { login: "second-bot", token: ROTATED, tokenSecret: "SECOND_BOT_TOKEN" });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  assert.equal((other.body as GitIdentity).tokenSecret, "SECOND_BOT_TOKEN");

  // The token's Secret name is fixed once the identity exists.
  await expectError(
    await putJson(`${base}/first-bot`, daemon.token, { tokenSecret: "OTHER_SECRET" } as Record<string, unknown>),
    400,
    "invalid_request",
  );
  // Unknown id, wrong method, unknown route.
  await expectError(await getJson(`${base}/nobody`, daemon.token), 404, "not_found");
  await expectError(await putJson(`${base}/nobody`, daemon.token, { name: "x" }), 404, "not_found");
  const method = await sendMethod(base, daemon.token, "DELETE");
  assert.equal(method.status, 405, JSON.stringify(method.body));
  await expectError(await getJson(`${base}/first-bot/extra`, daemon.token), 404, "not_found");
});

test("an identity that claims a Secret stored by hand replaces its value", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const stored = await postJson(`${daemon.url}/api/secrets`, daemon.token, { name: "GH_TOKEN", value: TOKEN });
  assert.equal(stored.status, 201, JSON.stringify(stored.body));
  const created = await postJson(`${daemon.url}/api/git-identities`, daemon.token, {
    login: "pat-a-mat-bot",
    token: ROTATED,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(secretsFileOf(daemon.home)["secret/GH_TOKEN"], ROTATED, "the identity's token is the Secret's value now");
  // Deleting the identity takes the Secret with it, however it was first stored.
  assert.equal((await sendMethod(`${daemon.url}/api/git-identities/pat-a-mat-bot`, daemon.token, "DELETE")).status, 204);
  assert.equal(secretsFileOf(daemon.home)["secret/GH_TOKEN"], undefined);
});
