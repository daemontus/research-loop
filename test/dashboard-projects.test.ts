/**
 * The Dashboard's Git identities and Projects pages in a real browser, against
 * a real daemon (ticket 30): an identity is registered with a write-only
 * token (the token never appears in the page), a Project is created, edited
 * and deleted, and choosing the Project in the launch form **pre-fills the
 * form** — the clone source, the Environment, the Workflow, the model, the
 * identity, the recipients — and launches a Session in it.
 *
 * The Session's scripted turns make only control-tool calls, so nothing here
 * needs Podman to execute; the Project's repository is a local bare
 * repository, so the clone touches nothing but the filesystem.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import type { Project, Session } from "../src/schema.ts";
import { completeSetup, getJson, postJson, putJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { makeBareRepo } from "./helpers/github.ts";
import { sessionOf, writeScript } from "./helpers/session.ts";

const TOKEN = "ghp_T30sentinelBROWSERtoken0123456789";
const ROTATED = "ghp_T30rotatedBROWSERtoken9876543210";

test("the Dashboard registers a Git identity (token write-only), edits a Project and launches in it with the form pre-filled", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-projects-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = makeBareRepo(path.join(dir, "remotes"));
  const script = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
      // The Project binds a Compaction strategy that uses a model.
      "worker:compaction": [{ text: "nothing to summarise" }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
  t.after(() => daemon.stop());
  const browser = await chromium.launch().catch((error: unknown) => {
    throw new Error(
      `Chromium for Playwright could not start. Run \`npx playwright install chromium\` once. ${String(error)}`,
    );
  });
  t.after(() => browser.close());

  const page = await browser.newPage();
  await completeSetup(daemon);
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("nav-sessions").waitFor({ timeout: 60_000 });

  // ---- the Git identities page -------------------------------------------
  await page.getByTestId("nav-identities").click();
  await page.getByTestId("new-identity-login").waitFor({ timeout: 60_000 });
  await page.getByTestId("identities-empty").waitFor({ timeout: 60_000 });
  await page.getByTestId("new-identity-login").fill("pat-a-mat-bot");
  await page.getByTestId("new-identity-token").fill(TOKEN);
  await page.getByTestId("create-identity").click();
  const row = page.locator('[data-testid="identity"][data-identity-id="pat-a-mat-bot"]');
  await row.waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("new-identity-token").inputValue(), "", "the token field is cleared on save");
  assert.equal((await page.content()).includes(TOKEN), false, "the token is nowhere in the page after saving");
  assert.match((await row.getByTestId("identity-login").textContent()) ?? "", /pat-a-mat-bot/);
  assert.match(
    (await row.getByTestId("identity-commit").textContent()) ?? "",
    /pat-a-mat-bot <pat-a-mat-bot@users\.noreply\.github\.com>/,
  );
  assert.match((await row.getByTestId("identity-token-secret-name").textContent()) ?? "", /GH_TOKEN/);
  assert.equal(await row.getByTestId("identity-has-token").getAttribute("data-has-token"), "yes");
  assert.equal(
    fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8").includes(TOKEN),
    true,
    "the token was stored in the owner-only secrets file",
  );
  // Rotate the token from the page.
  await row.getByTestId("identity-replace-token").fill(ROTATED);
  await row.getByTestId("rotate-identity-token").click();
  await waitFor(
    "the identities notice",
    async () => (((await page.getByTestId("identities-notice").textContent()) ?? "").includes("Rotated") ? true : null),
    { timeoutMs: 60_000 },
  );
  assert.equal((await page.content()).includes(ROTATED), false, "the rotated token is not shown either");
  assert.equal(fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8").includes(ROTATED), true);

  // ---- the Projects page -------------------------------------------------
  await page.getByTestId("nav-projects").click();
  await page.getByTestId("project-repo-url").waitFor({ timeout: 60_000 });
  await page.getByTestId("projects-empty").waitFor({ timeout: 60_000 });
  await page.getByTestId("project-name").fill("Widget factory");
  await page.getByTestId("project-repo-url").fill(repo.dir);
  await page.getByTestId("project-repo-branch").fill("main");
  await page.getByTestId("project-model").fill("faux/m1");
  await page.getByTestId("project-workflow").selectOption("one-shot");
  await page.getByTestId("project-identity").selectOption("pat-a-mat-bot");
  await page.getByTestId("project-recipients").fill("project-owner@example.com");
  await page.getByTestId("project-allowlist").fill("octocat\nreviewer-one");
  // Ticket 34: the reply switch is off unless the Operator ticks it.
  assert.equal(await page.getByTestId("project-reply-to-mentions").isChecked(), false, "replies are off by default");
  await page.getByTestId("project-reply-to-mentions").check();
  const workerSlot = page.getByTestId("project-slot-worker-definition");
  await workerSlot.waitFor({ timeout: 60_000 });
  await waitFor("the Slot's Agent definitions", async () =>
    (await workerSlot.locator('option[value="worker"]').count()) === 1 ? true : null,
  );
  await workerSlot.selectOption("worker");
  await page.getByTestId("save-project").click();
  const projectRow = page.locator('[data-testid="project"][data-project-id="widget-factory"]');
  await projectRow.waitFor({ timeout: 60_000 });
  assert.match((await projectRow.getByTestId("project-repo-label").textContent()) ?? "", /repo\.git#main/);
  const stored = (await getJson(`${daemon.url}/api/projects/widget-factory`, daemon.token)).body as Project;
  assert.equal(stored.identity, "pat-a-mat-bot");
  assert.deepEqual(stored.allowlist, ["octocat", "reviewer-one"]);
  assert.deepEqual(stored.recipients, ["project-owner@example.com"]);
  assert.deepEqual(stored.bindings, { worker: { definition: "worker" } });
  assert.equal(stored.replyToMentions, true, "the reply switch was saved with the Project");
  assert.match(
    (await projectRow.textContent()) ?? "",
    /mentions answered/,
    "the Project's row says its mentions are answered",
  );

  // Things the form shows rarely or not at all, set through the API: an edit
  // of another field must keep every one of them.
  assert.equal(
    (await postJson(`${daemon.url}/api/secrets`, daemon.token, { name: "PROJECT_KEY", value: "project-key-0123" })).status,
    201,
  );
  const rich = {
    secrets: ["PROJECT_KEY"],
    bindings: {
      worker: {
        definition: "worker",
        compaction: { strategy: "threshold-summary", model: "faux/m1", options: { thresholdPercent: 70 } },
      },
    },
    limits: { maxDepth: 2, maxTotalSpawned: null },
    tokenBudget: 900_000,
  };
  const enriched = await putJson(`${daemon.url}/api/projects/widget-factory`, daemon.token, rich);
  assert.equal(enriched.status, 200, JSON.stringify(enriched.body));
  await page.reload({ waitUntil: "domcontentloaded" });
  await projectRow.waitFor({ timeout: 60_000 });

  // Edit it: the form is filled with what was stored, and the name changes.
  await projectRow.getByTestId("edit-project").click();
  await waitFor(
    "the edit form to be filled",
    async () => ((await page.getByTestId("project-name").inputValue()) === "Widget factory" ? true : null),
    { timeoutMs: 60_000 },
  );
  assert.equal(await page.getByTestId("project-repo-url").inputValue(), repo.dir);
  assert.equal(
    await page.getByTestId("project-reply-to-mentions").isChecked(),
    true,
    "the edit form shows the stored reply switch",
  );
  await page.getByTestId("project-reply-to-mentions").uncheck();
  await page.getByTestId("project-name").fill("Widget factory 2");
  await page.getByTestId("save-project").click();
  await waitFor(
    "the edited Project",
    async () =>
      (((await projectRow.getByTestId("project-name-label").textContent()) ?? "") === "Widget factory 2" ? true : null),
    { timeoutMs: 60_000 },
  );
  const edited = (await getJson(`${daemon.url}/api/projects/widget-factory`, daemon.token)).body as Project;
  assert.equal(edited.name, "Widget factory 2");
  assert.equal(edited.replyToMentions, false, "unticking the box turns the replies off again");
  assert.deepEqual(
    { secrets: edited.secrets, bindings: edited.bindings, limits: edited.limits, tokenBudget: edited.tokenBudget },
    rich,
    "saving keeps what the Operator did not touch",
  );
  assert.equal(
    /mentions answered/.test((await projectRow.textContent()) ?? ""),
    false,
    "and the row stops saying its mentions are answered",
  );

  // ---- the launch form: choosing the Project pre-fills it ----------------
  await page.getByTestId("nav-sessions").click();
  await page.getByTestId("nav-launch").click();
  await page.getByTestId("launch-project").waitFor({ timeout: 60_000 });
  await page.getByTestId("launch-project").selectOption("widget-factory");
  await waitFor(
    "the Project's defaults to fill the form",
    async () =>
      (await page.getByTestId("launch-clone-url").inputValue()) === repo.dir &&
      (await page.getByTestId("launch-model").inputValue()) === "faux/m1" &&
      (await page.getByTestId("launch-identity").inputValue()) === "pat-a-mat-bot" &&
      (await page.getByTestId("launch-recipients").inputValue()) === "project-owner@example.com"
        ? true
        : null,
    { timeoutMs: 60_000 },
  );
  assert.equal(await page.getByTestId("launch-source").inputValue(), "clone", "the source is the Project's repository");
  assert.equal(await page.getByTestId("launch-clone-branch").inputValue(), "main");
  assert.equal(await page.getByTestId("launch-workflow").inputValue(), "one-shot");
  await waitFor(
    "the worker Slot binding to be the Project's",
    async () => ((await page.getByTestId("launch-slot-worker-definition").inputValue()) === "worker" ? true : null),
    { timeoutMs: 60_000 },
  );

  // The Project's Secret is ticked and can be withheld; the identity's own
  // token comes with the identity and cannot.
  const projectKey = page.locator('[data-testid="launch-secret"][data-secret-name="PROJECT_KEY"]');
  const identityToken = page.locator('[data-testid="launch-secret"][data-secret-name="GH_TOKEN"]');
  assert.equal(await projectKey.isChecked(), true);
  assert.equal(await identityToken.isChecked(), true);
  assert.equal(await identityToken.isDisabled(), true, "the identity's token is locked");
  await projectKey.uncheck();

  // Launch from the pre-filled form.
  await page.getByTestId("launch-prompt").fill("Do the widget work.");
  await page.getByRole("button", { name: "Launch", exact: true }).click();
  const session = await waitFor(
    "the launched Session",
    async () => {
      const response = await getJson(`${daemon.url}/api/sessions`, daemon.token);
      const sessions = (response.body as { sessions: unknown[] }).sessions;
      if (sessions.length > 0) return sessionOf(sessions[0]);
      const refused = page.locator('p.error[role="alert"]');
      if ((await refused.count()) > 0) assert.fail(`the launch was refused: ${await refused.first().textContent()}`);
      return null;
    },
    { timeoutMs: 60_000 },
  );
  assert.equal(session.project, "widget-factory");
  assert.equal(session.identity, "pat-a-mat-bot");
  assert.equal(session.model, "faux/m1");
  assert.deepEqual(session.recipients, ["project-owner@example.com"]);
  assert.deepEqual(session.skills.map((skill) => skill.name), ["github"], "the identity attaches the bundled github skill");
  assert.deepEqual(session.secrets, ["GH_TOKEN"], "the unticked Secret is withheld");
  assert.equal(session.limits.maxDepth, 2);
  assert.equal(session.tokenBudget, 900_000);
  assert.deepEqual(session.bindings.find((entry) => entry.slot === "worker")?.compaction.options.thresholdPercent, 70);
  // The Session ran on the Project's repository: the Sandbox has its README.
  const layers = path.join(daemon.home, "sessions", session.id, "sandbox", "layers");
  const trees = fs.readdirSync(layers).map((id) => path.join(layers, id, "tree"));
  assert.ok(trees.some((tree) => fs.existsSync(path.join(tree, "README.md"))), "the Sandbox was cloned from the Project");
  // The Dashboard launch form does not auto-approve Final approval, so the
  // Session stops there for the Operator: give it here, through the API.
  const waiting = await waitFor(
    "the Session to reach Final approval",
    async () => {
      const response = await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token);
      const current = sessionOf(response.body as Session);
      return current.status === "awaiting_final_approval" || current.status === "failed" ? current : null;
    },
    { timeoutMs: 120_000 },
  );
  assert.equal(waiting.status, "awaiting_final_approval", `the Session awaits Final approval: ${String(waiting.error)}`);
  const approved = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const finished = await waitFor(
    "the Session to finish",
    async () => {
      const response = await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token);
      const current = sessionOf(response.body as Session);
      return current.status === "completed" || current.status === "failed" ? current : null;
    },
    { timeoutMs: 120_000 },
  );
  assert.equal(finished.status, "completed", `the Session completed: ${String(finished.error)}`);

  // ---- delete the Project from the page -----------------------------------
  await page.getByTestId("nav-projects").click();
  await page.getByTestId("project-repo-url").waitFor({ timeout: 60_000 });
  await projectRow.getByTestId("delete-project").click();
  await waitFor(
    "the Project to be gone",
    async () =>
      ((await getJson(`${daemon.url}/api/projects`, daemon.token)).body as { projects: unknown[] }).projects.length === 0
        ? true
        : null,
    { timeoutMs: 60_000 },
  );
  await page.getByTestId("projects-empty").waitFor({ timeout: 60_000 });
});
