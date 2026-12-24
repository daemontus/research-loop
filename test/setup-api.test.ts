/**
 * The first-run setup API (ticket 17): `GET /api/setup`,
 * `POST /api/setup/check` and `POST /api/setup/complete`.
 *
 * A fresh data directory reports `needed: true` with the steps that are not
 * done; adding a Provider with an API key and building an Environment makes it
 * `needed: false` without any completion record; finishing or skipping the flow
 * records the completion and the outcome of the Podman check. A daemon whose
 * Podman binary does not exist reports `podman.ok: false` with a remediation on
 * every failed check — and still lets the Operator complete the setup.
 *
 * Nothing here launches a Session on the catalog Provider it adds: the key is
 * fake and the Provider is never called.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { PodmanCheckReport, SetupStatus } from "../src/schema.ts";
import { getJson, postJson, sendMethod, startDaemonProcess, type DaemonHandle } from "./helpers/daemon.ts";

async function setup(daemon: DaemonHandle): Promise<SetupStatus> {
  const response = await getJson(`${daemon.url}/api/setup`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as SetupStatus;
}

test("a fresh data directory needs setup: the Podman check runs, and the steps say what is missing", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const status = await setup(daemon);
  assert.equal(status.needed, true, "a fresh data directory leads to the setup flow");
  assert.equal(status.completedAt, null, "no completion has been recorded");
  assert.equal(status.skipped, false);
  assert.equal(status.podmanOk, null, "no Podman outcome has been recorded yet");

  // The four steps, in order, with the Git identity step optional.
  assert.deepEqual(
    status.steps.map((step) => step.id),
    ["podman", "provider", "environment", "git-identity"],
  );
  assert.deepEqual(
    status.steps.map((step) => step.optional),
    [false, false, false, true],
  );
  const byId = new Map(status.steps.map((step) => [step.id, step]));
  assert.equal(byId.get("provider")?.done, false, "the built-in faux Provider does not count as configured");
  assert.equal(byId.get("environment")?.done, false, "nothing is built yet");
  assert.equal(byId.get("git-identity")?.done, false, "no Git identity is stored yet");
  assert.match(byId.get("git-identity")?.detail ?? "", /No Git identity yet/);
  assert.match(byId.get("git-identity")?.detail ?? "", /Identities page/, "the step says where to add one");
  assert.match(byId.get("git-identity")?.detail ?? "", /Secret/, "and what a Git identity stores");

  // The Podman check on this host: rootless Podman is here, so every check passes.
  assert.equal(status.podman.binary, "podman");
  assert.equal(status.podman.ok, true, JSON.stringify(status.podman.checks));
  assert.match(status.podman.version ?? "", /^\d+\.\d+/);
  assert.deepEqual(
    status.podman.checks.map((check) => check.name),
    ["podman", "rootless", "subuid", "fuse", "storage", "limits"],
  );
  for (const check of status.podman.checks) {
    assert.ok(check.detail.length > 5, `${check.name} says what it found`);
    if (check.ok) assert.equal(check.remediation, "", `${check.name} passed, so it has no remediation`);
    else assert.ok(check.remediation.length > 20, `${check.name} failed, so it says what to do`);
  }
  // Everything but the Podman step is missing on a healthy host.
  assert.deepEqual(status.missing, ["provider", "environment"]);

  // The check can be run again on its own.
  const check = await postJson(`${daemon.url}/api/setup/check`, daemon.token, {});
  assert.equal(check.status, 200);
  assert.equal((check.body as PodmanCheckReport).ok, true);
  assert.deepEqual((check.body as PodmanCheckReport).checks, status.podman.checks);
});

test("a configured data directory skips the flow, and completing the flow records it", async (t) => {
  // A data directory configured through the API — a Provider with a key and a built Environment.
  const configured = await startDaemonProcess();
  t.after(() => configured.stop());

  const added = await postJson(`${configured.url}/api/providers`, configured.token, {
    kind: "catalog",
    id: "anthropic",
    apiKey: "sk-ant-api03-SETUP-API-SENTINEL-0001",
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  let status = await setup(configured);
  assert.equal(status.needed, true, "a Provider alone is not a configured Factory");
  assert.deepEqual(status.missing, ["environment"]);
  assert.equal(status.steps.find((step) => step.id === "provider")?.done, true);

  const build = await fetch(`${configured.url}/api/environments/default/build`, {
    method: "POST",
    headers: { Authorization: `Bearer ${configured.token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(build.status, 200);
  await build.text();

  status = await setup(configured);
  assert.equal(status.needed, false, "a Provider with a key and a built Environment skip the flow");
  assert.equal(status.completedAt, null, "and no completion had to be recorded for that");
  assert.deepEqual(status.missing, []);
  assert.equal(status.steps.find((step) => step.id === "environment")?.done, true);
  assert.equal(status.steps.find((step) => step.id === "podman")?.done, true);

  // A fresh data directory: skipping the flow records the completion.
  const fresh = await startDaemonProcess();
  t.after(() => fresh.stop());
  const skipped = await postJson(`${fresh.url}/api/setup/complete`, fresh.token, { skipped: true });
  assert.equal(skipped.status, 200, JSON.stringify(skipped.body));
  const after = skipped.body as SetupStatus;
  assert.equal(after.needed, false, "a completed flow is not shown again");
  assert.equal(after.skipped, true);
  assert.equal(after.podmanOk, true, "the Podman outcome is recorded with the completion");
  assert.ok(after.completedAt !== null && !Number.isNaN(Date.parse(after.completedAt)), "the time is recorded");
  assert.deepEqual(after.missing, ["provider", "environment"], "the steps are still honest about what is missing");

  // It is still not needed after a restart on the same data directory.
  const restarted = await startDaemonProcess({ home: fresh.home });
  t.after(() => restarted.stop());
  const again = await setup(restarted);
  assert.equal(again.needed, false);
  assert.equal(again.completedAt, after.completedAt);
  assert.equal(again.skipped, true);

  // Finishing without skipping replaces the record.
  const finished = await postJson(`${restarted.url}/api/setup/complete`, restarted.token, {});
  assert.equal(finished.status, 200);
  assert.equal((finished.body as SetupStatus).skipped, false);
  assert.equal((finished.body as SetupStatus).needed, false);
});

test("a stored Git identity makes the optional step done; it is never part of missing", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  // Nothing configured: the optional step is not done and says where to add one.
  let status = await setup(daemon);
  const before = status.steps.find((step) => step.id === "git-identity");
  assert.equal(before?.done, false);
  assert.equal(before?.optional, true);
  assert.deepEqual(status.missing, ["provider", "environment"], "the optional step is never missing");

  const created = await postJson(`${daemon.url}/api/git-identities`, daemon.token, {
    login: "pat-a-mat-bot",
    token: "ghp_T30sentinelSETUPstepTOKEN0123456789",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  status = await setup(daemon);
  const after = status.steps.find((step) => step.id === "git-identity");
  assert.equal(after?.done, true, "a stored Git identity makes the step done");
  assert.equal(after?.optional, true, "and it stays optional");
  assert.match(after?.detail ?? "", /pat-a-mat-bot/, "the step names the identities that exist");
  assert.deepEqual(status.missing, ["provider", "environment"], "the step still never counts as missing");
  assert.equal(status.needed, true, "the flow is still needed: no Provider and no Environment yet");

  // Deleting the identity makes the optional step say so again.
  const identityId = (created.body as { id: string }).id;
  const deleted = await sendMethod(`${daemon.url}/api/git-identities/${identityId}`, daemon.token, "DELETE");
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
  status = await setup(daemon);
  assert.equal(status.steps.find((step) => step.id === "git-identity")?.done, false);
});

test("a Podman check that fails reports a remediation on every failed check and does not block completion", async (t) => {
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_PODMAN: "/nonexistent/pat-a-mat-podman" } });
  t.after(() => daemon.stop());

  const status = await setup(daemon);
  assert.equal(status.podman.ok, false, "the Podman check failed");
  assert.equal(status.podman.binary, "/nonexistent/pat-a-mat-podman", "the probe used PAT_A_MAT_PODMAN");
  assert.equal(status.podman.version, null);
  const failed = status.podman.checks.filter((check) => !check.ok);
  assert.ok(failed.length >= 1, "at least the podman check failed");
  assert.equal(failed[0]?.name, "podman");
  for (const check of failed) {
    assert.ok(check.remediation.length > 20, `${check.name} says what to do about it`);
    assert.match(check.remediation, /podman|Podman/, `${check.name}'s remediation names Podman`);
  }
  for (const check of status.podman.checks.filter((entry) => entry.ok)) {
    assert.equal(check.remediation, "", `${check.name} passed, so it has no remediation`);
  }
  assert.equal(status.needed, true);
  assert.equal(status.steps.find((step) => step.id === "podman")?.done, false);
  assert.ok(status.missing.includes("podman"), "the Podman step is among the missing ones");

  // A failing Podman check does not block the Operator: the flow can still be completed.
  const completed = await postJson(`${daemon.url}/api/setup/complete`, daemon.token, {});
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  const after = completed.body as SetupStatus;
  assert.equal(after.needed, false, "the Operator can finish setup with Podman broken");
  assert.equal(after.podmanOk, false, "and the outcome is recorded honestly");
  assert.ok(after.completedAt !== null);
});

test("the setup routes refuse the wrong methods and unknown sub-paths", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const post = await sendMethod(`${daemon.url}/api/setup`, daemon.token, "POST");
  assert.equal(post.status, 405);
  assert.equal((post.body as { error: { code: string } }).error.code, "method_not_allowed");

  const getComplete = await getJson(`${daemon.url}/api/setup/complete`, daemon.token);
  assert.equal(getComplete.status, 405);

  const getCheck = await getJson(`${daemon.url}/api/setup/check`, daemon.token);
  assert.equal(getCheck.status, 405);

  const unknown = await getJson(`${daemon.url}/api/setup/frobnicate`, daemon.token);
  assert.equal(unknown.status, 404);
  assert.equal((unknown.body as { error: { code: string } }).error.code, "not_found");

  const badBody = await postJson(`${daemon.url}/api/setup/complete`, daemon.token, { skipped: "yes" });
  assert.equal(badBody.status, 400);
  assert.equal((badBody.body as { error: { code: string } }).error.code, "invalid_request");

  // No route here is reachable without the token.
  const unauthenticated = await getJson(`${daemon.url}/api/setup`);
  assert.equal(unauthenticated.status, 401);
});
