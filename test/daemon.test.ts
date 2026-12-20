/**
 * The daemon's first seam: token auth, the health endpoint, the store and the
 * static Dashboard shell. These tests start a real `pat-a-mat serve` process.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { ApiError, HealthResponse } from "../src/schema.ts";
import { REPO_ROOT, getJson, startDaemonProcess } from "./helpers/daemon.ts";

const PACKAGE_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;

test("the health endpoint refuses a request without the token", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const anonymous = await getJson(`${daemon.url}/api/health`);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("www-authenticate"), 'Bearer realm="pat-a-mat"');
  assert.ok(Value.Check(ApiError, anonymous.body), "an ApiError body");
  assert.equal((anonymous.body as ApiError).error.code, "unauthorized");

  const wrong = await getJson(`${daemon.url}/api/health`, "pat_not-the-token");
  assert.equal(wrong.status, 401);
});

test("the health endpoint answers with the token and reports the daemon version", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const { status, body } = await getJson(`${daemon.url}/api/health`, daemon.token);
  assert.equal(status, 200);
  assert.ok(Value.Check(HealthResponse, body), `health body matches the shared schema: ${JSON.stringify(body)}`);
  const health = body as HealthResponse;
  assert.equal(health.status, "ok");
  assert.equal(health.name, "pat-a-mat");
  assert.equal(health.version, PACKAGE_VERSION);
  assert.ok(health.uptimeSeconds >= 0);
});

test("every API route needs the token, and an unknown route is a 404 with it", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  for (const route of ["/api/sessions", "/api/health", "/api/unknown-route"]) {
    const anonymous = await getJson(`${daemon.url}${route}`);
    assert.equal(anonymous.status, 401, `${route} needs the token`);
  }

  const authorized = await getJson(`${daemon.url}/api/unknown-route`, daemon.token);
  assert.equal(authorized.status, 404);
  assert.equal((authorized.body as ApiError).error.code, "not_found");
});

test("the daemon binds loopback by default and prints no token value", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const url = new URL(daemon.url);
  assert.equal(url.hostname, "127.0.0.1");
  assert.ok(daemon.port > 0, "the daemon reports the port it picked");

  const output = daemon.output();
  assert.match(output, /API token: .*\/token/);
  assert.ok(!output.includes(daemon.token), "the token value is never printed");
});

test("the first run writes an owner-only token file and a SQLite store", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const tokenFile = path.join(daemon.home, "token");
  assert.ok(fs.existsSync(tokenFile), "token file exists");
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600, "the token file is owner-only");
  assert.equal(fs.readFileSync(tokenFile, "utf8").trim(), daemon.token);

  const database = path.join(daemon.home, "factory.db");
  assert.ok(fs.existsSync(database), "the SQLite store exists in the data directory");
});

test("PAT_A_MAT_TOKEN overrides the token file", async (t) => {
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_TOKEN: "pat_supplied-by-the-operator" } });
  t.after(() => daemon.stop());

  const withEnvToken = await getJson(`${daemon.url}/api/health`, "pat_supplied-by-the-operator");
  assert.equal(withEnvToken.status, 200);

  const withAnotherToken = await getJson(`${daemon.url}/api/health`, "pat_some-other-token");
  assert.equal(withAnotherToken.status, 401, "only the supplied token is accepted");

  assert.ok(!fs.existsSync(path.join(daemon.home, "token")), "no token file is written when the env supplies one");
  assert.match(daemon.output(), /API token: from PAT_A_MAT_TOKEN/);
});

test("the daemon serves the Dashboard shell and falls back to it for app routes", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const index = await fetch(`${daemon.url}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type") ?? "", /text\/html/);
  const html = await index.text();
  assert.match(html, /<div id="root">/);
  assert.match(html, /<script type="module"[^>]*src="\/assets\//);

  const appRoute = await fetch(`${daemon.url}/sessions/abc/agents/def`);
  assert.equal(appRoute.status, 200, "a deep link loads the app shell");
  assert.equal(await appRoute.text(), html);

  const missingAsset = await fetch(`${daemon.url}/assets/nope.js`);
  assert.equal(missingAsset.status, 404);
});

test("the daemon serves the built Dashboard assets", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const html = await (await fetch(`${daemon.url}/`)).text();
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  assert.ok(script !== undefined, `index.html references a built script: ${html}`);

  const asset = await fetch(`${daemon.url}${script}`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /javascript/);
  assert.ok((await asset.text()).length > 1000, "the built script is served in full");
});
