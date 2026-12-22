/**
 * The Dashboard's Session page for a planner Session's issue set (ticket 32),
 * in a real browser: the seeded Session carries an issue set, and the page's
 * **Issue set** section shows its epic labels, its status and version, and
 * every issue with its id, title, description, acceptance criteria, labels, the
 * issues that block it and — once created — the number it got on GitHub.
 *
 * The seed helper writes the Session and its transcripts into a temporary data
 * directory with the daemon's own store before the daemon starts, so no
 * Container, Environment image or Podman storage is involved.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { FactoryStore } from "../src/daemon/store.ts";
import { resolvePaths } from "../src/daemon/paths.ts";
import type { IssueSet } from "../src/schema.ts";
import { completeSetup, startDaemonProcess } from "./helpers/daemon.ts";
import { seedCompletedSession } from "./helpers/seed.ts";

const ISSUE_SET: IssueSet = {
  version: 2,
  status: "created",
  epic: "m3-github",
  title: "M3: GitHub",
  summary: "The layering: store, Checkpoints, Integration.",
  issues: [
    {
      id: "i1",
      title: "Add the layered store",
      description: "Build the Layer store.",
      acceptanceCriteria: ["a Layer is written once and never changed"],
      labels: ["store"],
      dependsOn: [],
      created: { number: 1 },
    },
    {
      id: "i2",
      title: "Freeze a Checkpoint from an Overlay",
      description: "Turn an Overlay into a Checkpoint Layer.",
      acceptanceCriteria: ["a Checkpoint is a delta Layer", "whiteouts are recorded"],
      labels: ["store"],
      dependsOn: ["i1"],
      created: { number: 2 },
    },
  ],
};

test("the Dashboard shows a planner Session's issue set with its epic labels, edges and created numbers", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-issue-set-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const seeded = seedCompletedSession(home, {
    id: "ses_issueset",
    prompt: "Turn M3 into GitHub issues.",
    transcripts: [{ slot: "worker", role: "worker", count: 2 }],
  });
  const store = new FactoryStore(resolvePaths(home).database);
  try {
    store.setSessionIssueSet(seeded.id, ISSUE_SET);
  } finally {
    store.close();
  }
  const daemon = await startDaemonProcess({ home });
  t.after(() => daemon.stop());
  const browser = await chromium.launch().catch((error: unknown) => {
    throw new Error(`Chromium for Playwright could not start. Run \`npx playwright install chromium\` once. ${String(error)}`);
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await completeSetup(daemon);
  await page.addInitScript({
    content: `window.localStorage.setItem("pat-a-mat.token", ${JSON.stringify(daemon.token)});`,
  });
  await page.goto(`${daemon.url}/#/sessions/${seeded.id}`, { waitUntil: "domcontentloaded" });

  await page.getByTestId("issue-set").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("issue-sets-empty").count(), 0, "the issue set replaces the empty state");
  assert.equal(await page.getByTestId("issue-set").getAttribute("data-issue-set-status"), "created");
  assert.equal(await page.getByTestId("issue-set").getAttribute("data-issue-set-version"), "2");
  assert.equal(await page.getByTestId("issue-set-title").textContent(), "M3: GitHub");
  assert.equal(await page.getByTestId("issue-set-status").textContent(), "created");
  assert.equal(await page.getByTestId("issue-set-version").textContent(), "version 2");
  assert.equal(await page.getByTestId("issue-set-progress").textContent(), "2 issues, 2 created");
  assert.equal(await page.getByTestId("issue-set-labels").textContent(), "Epic labels: epic, epic/m3-github");
  assert.equal(await page.getByTestId("issue-set-summary").textContent(), "The layering: store, Checkpoints, Integration.");

  const row = (id: string): string => `[data-testid="issue-set-issue"][data-issue-id="${id}"]`;
  assert.equal(await page.getByTestId("issue-set-issue").count(), 2);
  assert.equal(await page.locator(row("i1")).getAttribute("data-created-number"), "1");
  assert.equal(await page.locator(row("i2")).getAttribute("data-created-number"), "2");
  assert.equal(await page.locator(`${row("i1")} [data-testid="issue-set-issue-title"]`).textContent(), ISSUE_SET.issues[0]?.title);
  assert.equal(
    await page.locator(`${row("i1")} [data-testid="issue-set-issue-description"]`).textContent(),
    "Build the Layer store.",
  );
  assert.equal(
    await page.locator(`${row("i1")} [data-testid="issue-set-issue-criterion"]`).first().textContent(),
    "a Layer is written once and never changed",
  );
  assert.equal(
    await page.locator(`${row("i2")} [data-testid="issue-set-issue-criterion"]`).count(),
    2,
    "every acceptance criterion of an issue is shown",
  );
  assert.equal(
    await page.locator(`${row("i2")} [data-testid="issue-set-issue-number"]`).textContent(),
    "#2",
    "the number the issue got on GitHub is shown",
  );
  assert.equal(
    await page.locator(`${row("i1")} [data-testid="issue-set-issue-labels"]`).textContent(),
    "Labels: epic, epic/m3-github, store",
  );
  assert.equal(
    await page.locator(`${row("i2")} [data-testid="issue-set-issue-blocked-by"]`).textContent(),
    "Blocked by: i1",
    "the dependency edge is shown",
  );
  assert.equal(
    await page.locator(`${row("i1")} [data-testid="issue-set-issue-blocked-by"]`).textContent(),
    "Blocked by: (nothing)",
  );
});
