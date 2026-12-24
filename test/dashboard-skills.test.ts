/**
 * The Dashboard's Skill library page in a real browser, against a real daemon:
 * the Operator adds a local skill folder (and sees a bad folder refused),
 * pins and unpins it, removes it, adds it back, and launches a Session with it
 * from the launch form's skills multi-select. The scripted faux turns make no
 * tool call that would start a Container, so nothing here needs Podman to run
 * a command.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { getJson, postJson, startDaemonProcess, waitFor, completeSetup } from "./helpers/daemon.ts";
import { makeSkillFolder } from "./helpers/skills.ts";

test("the Dashboard adds, pins and removes a local skill, and launches a Session with it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-skills-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = makeSkillFolder(dir, {
    name: "demo-skill",
    description: "The demo skill: how to demo in the browser.",
    files: { "notes.txt": "notes for the demo\n" },
  });

  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
      },
    }),
  );
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const browser = await chromium.launch().catch((error: unknown) => {
    throw new Error(
      `Chromium for Playwright could not start. Run \`npx playwright install chromium\` once. ${String(error)}`,
    );
  });
  t.after(() => browser.close());

  const page = await browser.newPage();
  // This test is not about the first-run setup flow (ticket 17): a fresh data
  // directory would land the page on `#/setup`, so the test skips the flow the
  // way an Operator would, through POST /api/setup/complete.
  await completeSetup(daemon);
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("nav-sessions").waitFor({ timeout: 60_000 });

  // Since ticket 30 a fresh library is not empty: it holds the Factory's own
  // bundled `github` skill, so the launch form offers that one and no other.
  await page.getByTestId("nav-launch").click();
  await page.getByTestId("launch-skills").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("launch-skills-empty").count(), 0, "the launch form has a skill to offer");
  const offered = await page.getByTestId("launch-skills").locator("option").allTextContents();
  assert.equal(offered.length, 1, "the bundled skill is the only one in a fresh library");
  assert.match(offered[0] ?? "", /^github — /, "and it is the bundled github skill");

  // The Skill library page starts with the bundled skill alone.
  await page.getByTestId("nav-skills").click();
  await page.locator('[data-testid="skill"][data-skill-name="github"]').waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("skills-empty").count(), 0, "the library is not empty: the bundled skill is there");
  assert.equal(await page.locator('[data-testid="skill"]').count(), 1);

  // A bad folder is refused with a clear error and leaves the library as it was.
  await page.getByTestId("skill-local-path").fill(path.join(dir, "not-a-folder"));
  await page.getByTestId("add-local-skill").click();
  await page.getByTestId("skills-error").waitFor({ timeout: 60_000 });
  assert.match((await page.getByTestId("skills-error").textContent()) ?? "", /there is no folder/);
  assert.equal(await page.locator('[data-testid="skill"]').count(), 1, "nothing was added");
  assert.equal(await page.locator('[data-testid="skill"][data-skill-name="demo-skill"]').count(), 0);

  // Add the local skill folder.
  await page.getByTestId("skill-local-path").fill(folder);
  await page.getByTestId("add-local-skill").click();
  const row = page.locator('[data-testid="skill"][data-skill-name="demo-skill"]');
  await row.waitFor({ timeout: 60_000 });
  assert.equal((await row.getByTestId("skill-name").textContent()) ?? "", "demo-skill");
  assert.match((await row.getByTestId("skill-description").textContent()) ?? "", /The demo skill: how to demo in the browser\./);
  assert.match((await row.getByTestId("skill-source").textContent()) ?? "", new RegExp(`local folder ${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match((await row.getByTestId("skill-version").textContent()) ?? "", /sha256 [0-9a-f]{12}/);
  assert.equal(await row.getByTestId("skill-pinned").count(), 0);
  assert.equal(await page.getByTestId("skills-error").count(), 0, "the earlier error is cleared by the successful add");
  assert.match((await page.getByTestId("skills-notice").textContent()) ?? "", /Added demo-skill/);

  // Pin it: the badge appears and the button flips.
  await row.getByTestId("pin-skill").click();
  await row.getByTestId("skill-pinned").waitFor({ timeout: 60_000 });
  assert.match((await row.getByTestId("pin-skill").textContent()) ?? "", /Unpin/);
  assert.match((await page.getByTestId("skills-notice").textContent()) ?? "", /Pinned demo-skill/);

  // Unpin and pin again to leave it pinned for the launch.
  await row.getByTestId("pin-skill").click();
  await waitFor("the skill to be unpinned in the page", async () =>
    (await row.getByTestId("skill-pinned").count()) === 0 ? true : null,
  );
  await row.getByTestId("pin-skill").click();
  await row.getByTestId("skill-pinned").waitFor({ timeout: 60_000 });

  // Remove it: the row goes and only the bundled skill is left in the library.
  await row.getByTestId("remove-skill").click();
  await waitFor("the skill to leave the page", async () => ((await row.count()) === 0 ? true : null), {
    timeoutMs: 60_000,
  });
  assert.deepEqual(
    ((await getJson(`${daemon.url}/api/skills`, daemon.token)).body as { skills: Array<{ name: string }> }).skills
      .map((entry) => entry.name),
    ["github"],
  );
  assert.equal(await page.getByTestId("skills-empty").count(), 0, "the bundled skill keeps the page from being empty");

  // Add it back (unpinned this time), then launch with it.
  await page.getByTestId("skill-local-path").fill(folder);
  await page.getByTestId("add-local-skill").click();
  await page.locator('[data-testid="skill"][data-skill-name="demo-skill"]').waitFor({ timeout: 60_000 });

  await page.getByTestId("nav-sessions").click();
  await page.getByTestId("nav-launch").click();
  const select = page.getByTestId("launch-skills");
  await select.waitFor({ timeout: 60_000 });
  await select.selectOption("demo-skill");
  await page.getByTestId("launch-prompt").fill("Use the demo skill.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();

  // The Session was launched with the skill and recorded its copy's hash.
  const session = await waitFor("the launched Session to carry the skill", async () => {
    const body = (await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as {
      sessions: Array<{ id: string; status: string; skills: Array<{ name: string; contentHash: string }> }>;
    };
    const first = body.sessions[0];
    if (first === undefined) return null;
    return first.skills.some((entry) => entry.name === "demo-skill") ? first : null;
  });
  const library = (await getJson(`${daemon.url}/api/skills/demo-skill`, daemon.token)).body as {
    name: string;
    contentHash: string;
  };
  assert.deepEqual(session.skills, [{ name: "demo-skill", contentHash: library.contentHash }]);
  // The UI launch waits for Final approval; the Operator gives it through the API.
  const awaiting = await waitFor("the Session to await Final approval", async () => {
    const body = (await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body as {
      status: string;
      error: string | null;
    };
    return body.status === "awaiting_final_approval" || body.status === "failed" ? body : null;
  }, { timeoutMs: 60_000 });
  assert.equal(awaiting.status, "awaiting_final_approval", awaiting.error ?? "");
  const approved = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal((approved.body as { status: string }).status, "completed");
});
