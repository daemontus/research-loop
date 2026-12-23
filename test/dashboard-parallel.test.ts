/**
 * The Dashboard's Session page for a Session with **parallel** Subagents
 * (ticket 21), in a real browser: one `propose_subagent` call proposes two
 * children at once, and the Subagent tree shows the two siblings (same
 * `parent`, ids `sa-1` and `sa-2`), each moving through its own states live,
 * with its own report, its own reviewer's verdict and its integration outcome
 * (and a Conflict's paths when it has them).
 *
 * The scripted faux turns only call control tools, so no Container starts;
 * the delays keep both children open long enough for the page to show them
 * live at the same time.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { completeSetup, postJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { sessionOf } from "./helpers/session.ts";

test("the Dashboard shows two sibling Subagents of one proposal at once, live, with their statuses and integration outcomes", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-parallel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        orchestrator: [
          {
            toolCalls: [
              {
                name: "propose_subagent",
                arguments: {
                  subagents: [
                    { workflow: "one-shot", brief: "write the notes" },
                    { workflow: "one-shot", brief: "write the summary", tier: "integration" },
                  ],
                },
              },
            ],
            delayMs: 300,
          },
          {
            toolCalls: [
              {
                name: "submit_result",
                arguments: { summary: "two children done", report: "Both siblings reported.", artifacts: [] },
              },
            ],
          },
        ],
        "sa-1.worker": [
          { toolCalls: [{ name: "submit_result", arguments: { summary: "notes done", report: "Notes report." } }], delayMs: 1500 },
        ],
        "sa-1.reviewer": [
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-1 verdict" } }], delayMs: 900 },
        ],
        "sa-2.worker": [
          { toolCalls: [{ name: "submit_result", arguments: { summary: "summary done", report: "Summary report." } }], delayMs: 1800 },
        ],
        "sa-2.reviewer": [
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-2 verdict" } }], delayMs: 900 },
        ],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "root verdict" } }] }],
      },
    }),
  );
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const browser = await chromium.launch().catch((error: unknown) => {
    throw new Error(`Chromium for Playwright could not start. Run \`npx playwright install chromium\` once. ${String(error)}`);
  });
  t.after(() => browser.close());

  const page = await browser.newPage();
  await completeSetup(daemon);
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("launch-prompt").waitFor({ timeout: 60_000 });

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run a multi-task Session with two children at once.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);

  await page.goto(`${daemon.url}/#/sessions/${session.id}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("subagent-tree").waitFor({ timeout: 60_000 });

  // Watch the tree live: both siblings are rendered, and both passed through
  // their own states before they completed.
  const seen = new Map<string, Set<string>>();
  let bothAtOnce = false;
  const readNodes = async (): Promise<Array<{ id: string; status: string; parent: string; integration: string }>> =>
    await page.locator('[data-testid="subagent-node"]').evaluateAll((elements) =>
      elements.map((element) => ({
        id: element.getAttribute("data-subagent-id") ?? "",
        status: element.getAttribute("data-status") ?? "",
        parent: element.getAttribute("data-parent") ?? "",
        integration: element.getAttribute("data-integration") ?? "",
      })),
    );
  await waitFor(
    "the Subagent tree to show both siblings and complete",
    async () => {
      const nodes = await readNodes();
      for (const node of nodes) {
        const set = seen.get(node.id) ?? new Set<string>();
        set.add(node.status);
        seen.set(node.id, set);
      }
      const live = nodes.filter((node) => node.status !== "completed" && node.status !== "failed" && node.status !== "aborted");
      if (live.length === 2) bothAtOnce = true;
      if (nodes.length !== 2) return null;
      // A sibling's own integration reads `none` until the whole batch is over
      // and the Factory has applied its Integration: wait for that too, or a
      // slow host can read `data-integration` between the two store writes.
      return nodes.every((node) => node.status === "completed" && node.integration !== "none") ? nodes : null;
    },
    { timeoutMs: 90_000, intervalMs: 50 },
  );
  assert.ok(seen.has("sa-1") && seen.has("sa-2"), "both siblings were rendered");
  assert.ok(
    bothAtOnce || [...seen.values()].every((statuses) => statuses.size > 1),
    `the page showed the siblings moving through their states (saw ${JSON.stringify([...seen].map(([id, set]) => [id, [...set]]))})`,
  );

  // The two siblings sit side by side under the root, each with its own
  // report, verdict, Tier badge and integration outcome.
  const sa1 = page.locator('[data-testid="subagent-node"][data-subagent-id="sa-1"]');
  const sa2 = page.locator('[data-testid="subagent-node"][data-subagent-id="sa-2"]');
  assert.equal(await sa1.getAttribute("data-parent"), "");
  assert.equal(await sa2.getAttribute("data-parent"), "");
  assert.equal(await sa1.getAttribute("data-depth"), "1");
  assert.equal(await sa2.getAttribute("data-depth"), "1");
  assert.equal(await sa1.getAttribute("data-workflow"), "one-shot");
  assert.equal(await sa2.getAttribute("data-workflow"), "one-shot");
  assert.equal(await sa1.getAttribute("data-integration"), "applied");
  assert.equal(await sa2.getAttribute("data-integration"), "applied");
  assert.equal(await sa1.locator('[data-testid="subagent-brief"]').first().textContent(), "write the notes");
  assert.equal(await sa2.locator('[data-testid="subagent-brief"]').first().textContent(), "write the summary");
  assert.equal(await sa1.locator('[data-testid="subagent-report"]').first().textContent(), "Notes report.");
  assert.equal(await sa2.locator('[data-testid="subagent-report"]').first().textContent(), "Summary report.");
  assert.equal(await sa1.locator('[data-testid="subagent-verdict"]').first().textContent(), "Reviewer's verdict: sa-1 verdict");
  assert.equal(await sa2.locator('[data-testid="subagent-verdict"]').first().textContent(), "Reviewer's verdict: sa-2 verdict");
  // sa-2 was proposed with the integration worker's Tier: its badge says so.
  assert.equal(await sa2.locator('[data-testid="subagent-tier"]').first().textContent(), "Tier integration");
  assert.equal(await sa1.locator('[data-testid="subagent-tier"]').count(), 0);
  // Neither is nested inside the other: they are siblings of the root.
  assert.equal(await sa1.locator('[data-testid="subagent-children"]').count(), 0);
  assert.equal(await sa2.locator('[data-testid="subagent-children"]').count(), 0);
  assert.equal(await page.locator('[data-testid="subagent-node"]').count(), 2);
  // Each sibling's own Agents are listed, with links to their transcripts.
  assert.deepEqual(
    await sa2
      .locator('[data-testid="subagent-agent-link"]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-agent-key"))),
    ["sa-2.worker", "sa-2.reviewer"],
  );
});
