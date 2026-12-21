/**
 * Disk and retention in the Dashboard (ticket 14), in a real browser, over a
 * daemon started on a seeded data directory (no Podman: the Sessions are
 * finished, with real Sandbox stores holding git repositories).
 *
 * The overview shows real disk numbers — free space on the data filesystem and
 * each Session's own bytes — and the Session page lists each Layer of its
 * Sandbox. Archiving asks first and shows the **git hazard scan** of the
 * Sandbox as a warning; the Operator confirms and the Session shows as
 * archived, with no Layers left. Deleting does the same and leaves a
 * **Tombstone**, which the overview lists and the Usage page marks on the
 * Session's row — its usage totals still counted. Purging removes a third
 * Session completely, usage records included, so its row leaves the Usage page
 * and the totals drop.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright";

import { getJson, startDaemonProcess, waitFor, completeSetup } from "./helpers/daemon.ts";
import { makeHazardRepo } from "./helpers/gitfixtures.ts";
import { retentionMechanismsOk, seedRetentionSession } from "./helpers/retention.ts";

async function unlock(page: Page, url: string, token: string): Promise<void> {
  // This test is not about the first-run setup flow (ticket 17): a fresh data
  // directory would land the page on `#/setup`, so the test skips the flow the
  // way an Operator would, through POST /api/setup/complete.
  await completeSetup({ url, token });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("launch-prompt").waitFor({ timeout: 20_000 });
  await page.locator('[data-testid="connection-status"][data-status="live"]').waitFor({ timeout: 20_000 });
}

test("the overview shows real disk use, the Session page its Layers, and archive, delete and purge each warn about git hazards first", async (t) => {
  const mechanisms = retentionMechanismsOk();
  if (!mechanisms.ok) {
    t.skip(mechanisms.reason);
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-retention-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remotes = path.join(dir, "remotes");
  // Each seeded Sandbox holds one repository with every hazard, so the warning
  // has something to list before an archive or a delete.
  const fixture = path.join(dir, "fixture");
  makeHazardRepo(path.join(fixture, "repo-a"), path.join(remotes, "a.git"));

  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const archiving = seedRetentionSession(home, { fixture, checkpoint: true, prompt: "Archive me\nsecond line" });
  const deleting = seedRetentionSession(home, { fixture, prompt: "Delete this one" });
  const purging = seedRetentionSession(home, { fixture, prompt: "Purge this one" });

  const daemon = await startDaemonProcess({ home });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await unlock(page, daemon.url, daemon.token);

  // -- the overview: free space and each Session's own disk use -------------
  const row = (sessionId: string): ReturnType<Page["locator"]> =>
    page.locator(`[data-testid="session"][data-session-id="${sessionId}"]`);
  await row(archiving.id).waitFor({ timeout: 30_000 });
  assert.match((await page.getByTestId("storage-free").textContent()) ?? "", /^[\d.]+ (B|kB|MB|GB|TB) free$/);
  assert.match((await page.getByTestId("storage-total").textContent()) ?? "", /^[\d.]+ (B|kB|MB|GB|TB)$/);
  assert.match((await page.getByTestId("storage-threshold").textContent()) ?? "", /10\.0 GB/);
  const diskBefore = Number(await row(archiving.id).getByTestId("session-disk").getAttribute("data-bytes"));
  assert.ok(diskBefore > 0, `the overview shows the Session's real disk use (${String(diskBefore)} bytes)`);
  assert.match((await row(archiving.id).getByTestId("session-disk").textContent()) ?? "", /^[\d.]+ (B|kB|MB|GB)$/);
  assert.equal((await row(archiving.id).getByTestId("session-layers-count").textContent())?.trim(), "2 Layers");
  assert.equal((await row(archiving.id).getByTestId("session-archived").count()), 0, "not archived yet");
  assert.equal((await page.getByTestId("disk-guard-banner").count()), 0, "the guard is not active");

  // -- the Session page: each Layer of its Sandbox --------------------------
  await page.goto(`${daemon.url}/#/sessions/${archiving.id}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("session-storage").waitFor({ timeout: 20_000 });
  const layerRows = page.getByTestId("layer-usage");
  await waitFor("the Layer rows to render", async () => ((await layerRows.count()) === 2 ? true : null), {
    timeoutMs: 20_000,
    intervalMs: 100,
  });
  const layerIds = (await layerRows.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("data-layer-id")),
  )) as string[];
  assert.deepEqual(layerIds, archiving.layers, "the Session page lists the Sandbox's own Layers");
  const layerBytes = await page
    .getByTestId("layer-bytes")
    .evaluateAll((nodes) => nodes.map((node) => Number(node.getAttribute("data-bytes"))));
  assert.equal(layerBytes.length, 2);
  assert.ok(layerBytes.every((bytes) => bytes > 0), `both Layer sizes are real numbers (${String(layerBytes)})`);
  assert.match((await page.getByTestId("session-storage-total").textContent()) ?? "", /^[\d.]+ (B|kB|MB|GB)$/);
  for (const kind of ["base", "checkpoint"]) {
    assert.ok(
      (await page.locator(`[data-testid="layer-usage"][data-kind="${kind}"]`).count()) === 1,
      `a ${kind} Layer is listed`,
    );
  }
  const categories = (await page.getByTestId("session-storage-categories").textContent()) ?? "";
  assert.match(categories, /layers /, "the category breakdown names the Layers");
  assert.match(categories, /transcripts /, "and the transcripts");

  // -- archive: the hazard warning comes first -------------------------------
  await page.getByTestId("archive-session").click();
  const confirm = page.locator('[data-testid="retention-confirm"][data-action="archive"]');
  await confirm.waitFor({ timeout: 20_000 });
  const hazardRepo = confirm.locator('[data-testid="hazard-repo"][data-repo-path="repo-a"]');
  await hazardRepo.waitFor({ timeout: 20_000 });
  assert.match((await confirm.getByTestId("hazard-scan-summary").textContent()) ?? "", /Git hazards found/i);
  assert.match((await hazardRepo.getByTestId("hazard-uncommitted").textContent()) ?? "", /README\.md/);
  assert.match((await hazardRepo.getByTestId("hazard-unpushed").textContent()) ?? "", /Commits no remote has/);
  assert.match((await hazardRepo.getByTestId("hazard-branches").textContent()) ?? "", /local-only/);
  assert.match((await hazardRepo.getByTestId("hazard-stashes").textContent()) ?? "", /stash@\{0\}/);
  // Going ahead anyway is allowed: a hazard is a warning, not a block.
  await confirm.getByTestId("confirm-archive").click();
  await page.getByTestId("session-archived-note").waitFor({ timeout: 30_000 });
  assert.match((await page.getByTestId("session-archived-note").textContent()) ?? "", /archived/i);
  await waitFor("the archived Session's Layers to go", async () =>
    (await page.getByTestId("session-storage-no-layers").count()) === 1 ? true : null,
  );
  assert.equal(await page.getByTestId("layer-usage").count(), 0, "no Layers left after an archive");
  assert.equal(await page.getByTestId("archive-session").count(), 0, "an archived Session offers no second archive");
  assert.equal(await page.getByTestId("plans").count(), 1, "its Plans section is still there");
  assert.equal(fs.existsSync(path.join(home, "sessions", archiving.id, "sandbox", "layers")), false);
  assert.equal(fs.existsSync(path.join(home, "sessions", archiving.id, "plans", "plan-1.json")), true);

  // -- back to the overview: the archived badge, fewer bytes -----------------
  await page.getByTestId("back-to-overview").click();
  await row(archiving.id).waitFor({ timeout: 20_000 });
  await row(archiving.id).getByTestId("session-archived").waitFor({ timeout: 20_000 });
  assert.equal((await row(archiving.id).getByTestId("session-layers-count").textContent())?.trim(), "no Layers");
  const diskAfter = Number(await row(archiving.id).getByTestId("session-disk").getAttribute("data-bytes"));
  assert.ok(diskAfter < diskBefore, `archiving freed space: ${String(diskAfter)} < ${String(diskBefore)}`);

  // -- delete: the same warning, then a Tombstone ---------------------------
  await page.goto(`${daemon.url}/#/sessions/${deleting.id}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("delete-session").waitFor({ timeout: 20_000 });
  await page.getByTestId("delete-session").click();
  const deleteConfirm = page.locator('[data-testid="retention-confirm"][data-action="delete"]');
  await deleteConfirm.locator('[data-testid="hazard-repo"][data-repo-path="repo-a"]').waitFor({ timeout: 20_000 });
  assert.match((await deleteConfirm.textContent()) ?? "", /Tombstone/);
  await deleteConfirm.getByTestId("confirm-delete").click();
  // The page goes back to the overview, where the Tombstone is listed.
  await page.getByTestId("removed-message").waitFor({ timeout: 30_000 });
  assert.match((await page.getByTestId("removed-message").textContent()) ?? "", /Deleted Delete this one/);
  await page.getByTestId("tombstones").waitFor({ timeout: 20_000 });
  const tombstoneRow = page.locator(`[data-testid="tombstone"][data-session-id="${deleting.id}"]`);
  await tombstoneRow.waitFor({ timeout: 20_000 });
  assert.equal((await tombstoneRow.getByTestId("tombstone-title").textContent())?.trim(), "Delete this one");
  assert.equal((await tombstoneRow.getByTestId("tombstone-outcome").textContent())?.trim(), "completed");
  assert.equal((await tombstoneRow.getByTestId("tombstone-cost").textContent())?.trim(), "$0.00525");
  assert.equal((await row(deleting.id).count()), 0, "the deleted Session left the overview's list");
  assert.equal(fs.existsSync(path.join(home, "sessions", deleting.id)), false, "its directory is gone");

  // -- the Usage page: the Tombstone is marked, and still counted -----------
  await page.getByTestId("nav-usage").click();
  await page.getByTestId("usage-total").waitFor({ timeout: 20_000 });
  const sessionRow = (sessionId: string): ReturnType<Page["locator"]> =>
    page.locator(`[data-testid="usage-session"][data-session="${sessionId}"]`);
  await sessionRow(deleting.id).waitFor({ timeout: 20_000 });
  assert.equal(await sessionRow(deleting.id).getAttribute("data-tombstoned"), "true");
  assert.equal((await sessionRow(deleting.id).getByTestId("usage-session-tombstone").textContent())?.trim(), "tombstoned");
  assert.equal(await sessionRow(archiving.id).getAttribute("data-tombstoned"), "false", "an archived Session is not tombstoned");
  assert.equal((await page.getByTestId("usage-total-requests").textContent())?.trim(), "6 requests");

  // -- purge: everything goes, usage records too ----------------------------
  await page.goto(`${daemon.url}/#/sessions/${purging.id}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("purge-session").waitFor({ timeout: 20_000 });
  await page.getByTestId("purge-session").click();
  const purgeConfirm = page.locator('[data-testid="retention-confirm"][data-action="purge"]');
  await purgeConfirm.locator('[data-testid="hazard-repo"][data-repo-path="repo-a"]').waitFor({ timeout: 20_000 });
  assert.match((await purgeConfirm.textContent()) ?? "", /cannot be undone/i);
  await purgeConfirm.getByTestId("confirm-purge").click();
  await page.getByTestId("removed-message").waitFor({ timeout: 30_000 });
  assert.match((await page.getByTestId("removed-message").textContent()) ?? "", /Purged/);
  await row(purging.id).waitFor({ state: "detached", timeout: 20_000 });
  assert.equal(fs.existsSync(path.join(home, "sessions", purging.id)), false);

  // Its usage records went with it: the row is gone and the total dropped.
  await page.getByTestId("nav-usage").click();
  await page.getByTestId("usage-total").waitFor({ timeout: 20_000 });
  await waitFor(
    "the purged Session's usage to leave the report",
    async () => ((await sessionRow(purging.id).count()) === 0 ? true : null),
    { timeoutMs: 20_000, intervalMs: 100 },
  );
  assert.equal((await page.getByTestId("usage-total-requests").textContent())?.trim(), "4 requests");
  // The deleted Session's row is still there: a delete keeps usage history.
  await sessionRow(deleting.id).waitFor({ timeout: 20_000 });
  assert.equal((await getJson(`${daemon.url}/api/tombstones`, daemon.token)).status, 200);
});
