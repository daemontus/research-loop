/**
 * Seam 1: Environments through the API (ticket 08).
 *
 * An Environment is a Dockerfile, an agent-facing description, its Cache paths
 * and a nested-Podman flag — plus the build state the Factory records. These
 * tests cover the record's whole life (create, edit, delete, validation, the
 * built-in default) and the image side: images tagged by the Dockerfile's
 * content hash, an unchanged Dockerfile reusing its image, an edit asking for
 * a new tag, `force` rebuilding anyway, a failed build recorded with its log,
 * and a launch refusing an Environment that is unknown or has no image.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";

import { Environment as EnvironmentSchema, EnvironmentListResponse, type Environment } from "../src/schema.ts";
import { environmentHash, environmentTag } from "../src/environments/default-environment.ts";
import { getJson, postJson, putJson, sendMethod, startDaemonProcess } from "./helpers/daemon.ts";
import { writeScript } from "./helpers/session.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function environmentOf(body: unknown): Environment {
  assert.ok(Value.Check(EnvironmentSchema, body), `an Environment body: ${JSON.stringify(body)}`);
  return body as Environment;
}

/** POST a build and read the streamed log to its end. */
async function build(url: string, token: string, body: Record<string, unknown> = {}): Promise<{ status: number; log: string }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, log: await response.text() };
}

test("Environments are records: the built-in default, create, edit, delete and validation", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const api = `${daemon.url}/api/environments`;

  // The built-in default Environment is seeded on start.
  const listed = await getJson(api, daemon.token);
  assert.equal(listed.status, 200);
  assert.ok(Value.Check(EnvironmentListResponse, listed.body), "the list matches the shared schema");
  const defaultEnvironment = environmentOf((listed.body as { environments: unknown[] }).environments[0]);
  assert.equal(defaultEnvironment.id, "default");
  assert.equal(defaultEnvironment.builtIn, true);
  assert.equal(defaultEnvironment.nestedPodman, false);
  assert.deepEqual(defaultEnvironment.cachePaths, []);
  assert.match(defaultEnvironment.dockerfile, /^FROM debian:stable-slim$/m);
  assert.equal(defaultEnvironment.dockerfileHash, environmentHash(defaultEnvironment.dockerfile));
  assert.equal(defaultEnvironment.built, false, "nothing is built yet");
  assert.equal(defaultEnvironment.image, null);

  // Create an Environment. Cache paths are normalised to paths inside /sandbox.
  const created = await postJson(api, daemon.token, {
    id: "rust",
    name: "Rust",
    dockerfile: "FROM debian:stable-slim\nRUN echo rust > /etc/rust\n",
    description: "Debian with the Rust toolchain. Build output goes to /sandbox/target.",
    cachePaths: ["/sandbox/target", "registry"],
    nestedPodman: false,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const rust = environmentOf(created.body);
  assert.equal(rust.id, "rust");
  assert.equal(rust.name, "Rust");
  assert.deepEqual(rust.cachePaths, ["/sandbox/target", "/sandbox/registry"]);
  assert.equal(rust.built, false);
  assert.equal(rust.builtIn, false);
  assert.equal(created.headers.get("Location"), "/api/environments/rust");

  // The Dockerfile is a plain file in the data directory; the id is its directory.
  const onDisk = path.join(daemon.home, "environments", "rust", "Dockerfile");
  assert.equal(fs.readFileSync(onDisk, "utf8"), "FROM debian:stable-slim\nRUN echo rust > /etc/rust\n");

  // A second id is refused; a nameless id is derived from the name.
  assert.equal((await postJson(api, daemon.token, { id: "rust", name: "Again" })).status, 409);
  const derived = await postJson(api, daemon.token, { name: "Python Things" });
  assert.equal(derived.status, 201, JSON.stringify(derived.body));
  assert.equal(environmentOf(derived.body).id, "python-things");

  // Edit: absent fields keep their value, present ones replace it.
  const edited = await putJson(`${api}/rust`, daemon.token, {
    description: "Rust, edited.",
    cachePaths: ["/sandbox/target"],
    nestedPodman: true,
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const editedRust = environmentOf(edited.body);
  assert.equal(editedRust.name, "Rust", "the name is untouched");
  assert.equal(editedRust.description, "Rust, edited.");
  assert.deepEqual(editedRust.cachePaths, ["/sandbox/target"]);
  assert.equal(editedRust.nestedPodman, true);
  assert.equal(editedRust.dockerfile, rust.dockerfile, "the Dockerfile is untouched");

  // Cache paths that cannot be Cache paths are refused.
  for (const [cachePaths, what] of [
    [["/etc/passwd"], "outside /sandbox"],
    [["/sandbox"], "the Sandbox root itself"],
    [["/sandbox/target", "/sandbox/target/deep"], "nested Cache paths"],
    [["/sandbox/target", "/sandbox/target"], "the same Cache path twice"],
    [["../escape"], "a path that climbs out"],
  ] as const) {
    const refused = await putJson(`${api}/rust`, daemon.token, { cachePaths });
    assert.equal(refused.status, 400, `${what} is refused: ${JSON.stringify(refused.body)}`);
    assert.equal((refused.body as { error: { code: string } }).error.code, "invalid_request");
  }
  assert.deepEqual(environmentOf((await getJson(`${api}/rust`, daemon.token)).body).cachePaths, ["/sandbox/target"]);

  // A bad id is refused, and so is a nameless one that cannot be a slug.
  assert.equal((await postJson(api, daemon.token, { id: "Not A Slug", name: "x" })).status, 400);
  assert.equal((await postJson(api, daemon.token, { name: "!!!" })).status, 400);

  // The built-in default can be edited but not deleted.
  const editedDefault = await putJson(`${api}/default`, daemon.token, {
    description: "The default Environment, described differently.",
  });
  assert.equal(editedDefault.status, 200, JSON.stringify(editedDefault.body));
  assert.equal(environmentOf(editedDefault.body).builtIn, true);
  const refusedDelete = await sendMethod(`${api}/default`, daemon.token, "DELETE");
  assert.equal(refusedDelete.status, 409);
  assert.equal((refusedDelete.body as { error: { code: string } }).error.code, "invalid_state");
  const withDockerfile = await putJson(`${api}/default`, daemon.token, {
    dockerfile: "FROM debian:stable-slim\nRUN echo changed > /etc/pat-a-mat-environment\n",
  });
  assert.equal(withDockerfile.status, 200);
  assert.notEqual(
    environmentOf(withDockerfile.body).dockerfileHash,
    defaultEnvironment.dockerfileHash,
    "editing the Dockerfile changes its content hash",
  );

  // Delete: the record and its Dockerfile go.
  const deleted = await sendMethod(`${api}/rust`, daemon.token, "DELETE");
  assert.equal(deleted.status, 204);
  assert.equal((await getJson(`${api}/rust`, daemon.token)).status, 404);
  assert.equal(fs.existsSync(path.join(daemon.home, "environments", "rust")), false);
  assert.equal((await getJson(`${api}/no-such-environment`, daemon.token)).status, 404);
  assert.equal((await putJson(`${api}/no-such-environment`, daemon.token, { name: "x" })).status, 404);
  assert.equal((await sendMethod(`${api}/no-such-environment`, daemon.token, "DELETE")).status, 404);

  // Method and body checks.
  assert.equal((await sendMethod(api, daemon.token, "DELETE")).status, 405);
  assert.equal((await postJson(api, daemon.token, { name: "x", colour: "red" })).status, 400);
});

test("images are tagged by content hash, reused when unchanged, rebuilt on edit and on request", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-env-api-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: writeScript(dir, "script.json", { agents: { worker: [], reviewer: [] } }) },
  });
  t.after(() => daemon.stop());
  const api = `${daemon.url}/api/environments`;
  const sessions = `${daemon.url}/api/sessions`;

  // Its own content every time: the host may still hold the image of an earlier run.
  const base = `FROM debian:stable-slim\nRUN echo ${Date.now()} > /etc/pat-a-mat-probe\n`;
  const created = await postJson(api, daemon.token, {
    id: "mini",
    name: "Mini",
    dockerfile: base,
    description: "Mini test Environment.",
  });
  assert.equal(created.status, 201);
  const mini = environmentOf(created.body);
  const firstTag = environmentTag(environmentHash(base));
  assert.equal(mini.dockerfileHash, environmentHash(base));

  // A launch before the first build is a 400 and leaves nothing behind.
  const refused = await postJson(sessions, daemon.token, { prompt: "hi", model: "faux/m1", environment: "mini" });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal((refused.body as { error: { code: string } }).error.code, "environment_not_built");
  assert.deepEqual(((await getJson(sessions, daemon.token)).body as { sessions: unknown[] }).sessions, []);

  // An Environment that does not exist is a 400 too.
  const unknown = await postJson(sessions, daemon.token, { prompt: "hi", model: "faux/m1", environment: "nope" });
  assert.equal(unknown.status, 400);
  assert.equal((unknown.body as { error: { code: string } }).error.code, "unknown_environment");
  assert.deepEqual(((await getJson(sessions, daemon.token)).body as { sessions: unknown[] }).sessions, []);

  // Build it: the log streams to the end, and the record holds the image.
  const built = await build(`${api}/mini/build`, daemon.token);
  assert.equal(built.status, 200);
  assert.match(built.log, /\[pat-a-mat\] building /);
  assert.match(built.log, /\[pat-a-mat\] built /);
  assert.match(built.log, /Successfully tagged/, "the podman build output is in the stream");
  const afterBuild = environmentOf((await getJson(`${api}/mini`, daemon.token)).body);
  assert.equal(afterBuild.built, true);
  assert.equal(afterBuild.image, firstTag, "the tag is the hash of the Dockerfile");
  assert.match(afterBuild.imageId ?? "", /^[0-9a-f]{12}/, "the record holds the image id");
  assert.equal(afterBuild.builtHash, environmentHash(base));
  assert.ok(afterBuild.builtAt !== null);
  assert.equal(afterBuild.buildError, null);
  assert.match(afterBuild.buildLog, /\[pat-a-mat\] built /, "the build log is kept on the record");

  // An unchanged Dockerfile reuses the image: no rebuild, and the record says so.
  const reused = await build(`${api}/mini/build`, daemon.token);
  assert.equal(reused.status, 200);
  assert.match(reused.log, /\[pat-a-mat\] reused /);
  assert.doesNotMatch(reused.log, /Successfully tagged/, "nothing was built the second time");
  const afterReuse = environmentOf((await getJson(`${api}/mini`, daemon.token)).body);
  assert.equal(afterReuse.image, firstTag);
  assert.equal(afterReuse.imageId, afterBuild.imageId);
  assert.equal(afterReuse.builtAt, afterBuild.builtAt, "a reuse does not move builtAt");

  // `force` builds the same Dockerfile again.
  const forced = await build(`${api}/mini/build`, daemon.token, { force: true });
  assert.equal(forced.status, 200);
  assert.match(forced.log, /\[pat-a-mat\] building /);
  assert.match(forced.log, /Successfully tagged/);
  const afterForce = environmentOf((await getJson(`${api}/mini`, daemon.token)).body);
  assert.equal(afterForce.image, firstTag, "the tag is the same: the content is the same");

  // Editing the Dockerfile changes the tag and needs a new build.
  const editedDockerfile = `${base}RUN echo two > /etc/pat-a-mat-probe\n`;
  const edited = await putJson(`${api}/mini`, daemon.token, { dockerfile: editedDockerfile });
  assert.equal(edited.status, 200);
  const afterEdit = environmentOf(edited.body);
  const secondTag = environmentTag(environmentHash(editedDockerfile));
  assert.notEqual(secondTag, firstTag, "a changed Dockerfile is a different content hash");
  assert.equal(afterEdit.dockerfileHash, environmentHash(editedDockerfile));
  assert.equal(afterEdit.built, false, "the image no longer matches the Dockerfile");
  assert.equal(afterEdit.image, firstTag, "the image that was built is still recorded");
  const refusedAfterEdit = await postJson(sessions, daemon.token, {
    prompt: "hi",
    model: "faux/m1",
    environment: "mini",
  });
  assert.equal(refusedAfterEdit.status, 400);
  assert.equal((refusedAfterEdit.body as { error: { code: string } }).error.code, "environment_not_built");

  const rebuilt = await build(`${api}/mini/build`, daemon.token);
  assert.equal(rebuilt.status, 200);
  assert.match(rebuilt.log, /Successfully tagged/);
  const afterRebuild = environmentOf((await getJson(`${api}/mini`, daemon.token)).body);
  assert.equal(afterRebuild.built, true);
  assert.equal(afterRebuild.image, secondTag, "the new image carries the new tag");
  assert.notEqual(afterRebuild.image, firstTag);

  // A build that fails is not an HTTP error: the log ends with the failure and
  // the record keeps the error, the log and the last image that worked.
  const broken = await putJson(`${api}/mini`, daemon.token, {
    dockerfile: "FROM debian:stable-slim\nRUN exit 7\n",
  });
  assert.equal(broken.status, 200);
  const failed = await build(`${api}/mini/build`, daemon.token);
  assert.equal(failed.status, 200);
  assert.match(failed.log, /\[pat-a-mat\] the build of .* FAILED/);
  const afterFailure = environmentOf((await getJson(`${api}/mini`, daemon.token)).body);
  assert.equal(afterFailure.built, false);
  assert.equal(afterFailure.image, secondTag, "the last working image stays recorded");
  assert.notEqual(afterFailure.buildError, null);
  assert.match(afterFailure.buildLog, /exit 7|error building|did not complete/i);
  // And a launch of it is still refused.
  const refusedBroken = await postJson(sessions, daemon.token, { prompt: "hi", model: "faux/m1", environment: "mini" });
  assert.equal(refusedBroken.status, 400);

  // An unknown Environment's build is a 404 before any log starts.
  const missing = await build(`${api}/nope/build`, daemon.token);
  assert.equal(missing.status, 404);
  assert.match(missing.log, /not_found/);
});
