/**
 * The Dashboard's Session page for a multi-task Session (ticket 20), in a
 * real browser: the Subagent tree renders the Session's Subagents nested by
 * parent (root -> one-shot child, root -> nested multi-task child -> its
 * one-shot grandchild), each with its Workflow, status, Tier, report, its own
 * reviewer's verdict and integration outcome; it updates live over the page's
 * `session` events; and a Subagent's own Agent link opens that nested Agent's
 * transcript page (`/agents/<subagentId>.<slot>`).
 *
 * The scripted faux turns only call control tools, so no Container starts;
 * the delays keep each phase open long enough for the page to show it live.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { completeSetup, postJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { sessionOf } from "./helpers/session.ts";

test("the Dashboard shows a multi-task Session's Subagent tree, live, and opens a nested Agent's transcript", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-multi-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        orchestrator: [
          { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "write the notes" }] } }], delayMs: 400 },
          { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "multi-task", brief: "nested work" }] } }], delayMs: 1200 },
          {
            toolCalls: [
              {
                name: "submit_result",
                arguments: { summary: "both subagents done", report: "The root orchestrator's report." },
              },
            ],
          },
        ],
        "sa-1.worker": [
          { toolCalls: [{ name: "submit_result", arguments: { summary: "note done", report: "Note report." } }], delayMs: 1200 },
        ],
        "sa-1.reviewer": [
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-1 verdict" } }], delayMs: 600 },
        ],
        "sa-2.orchestrator": [
          { toolCalls: [{ name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "the grandchild" }] } }], delayMs: 600 },
          {
            toolCalls: [
              { name: "submit_result", arguments: { summary: "nested done", report: "Nested report." } },
            ],
          },
        ],
        "sa-2-1.worker": [
          { toolCalls: [{ name: "submit_result", arguments: { summary: "grandchild done", report: "Grandchild report." } }], delayMs: 600 },
        ],
        "sa-2-1.reviewer": [
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-2-1 verdict" } }], delayMs: 300 },
        ],
        "sa-2.reviewer": [
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-2 verdict" } }], delayMs: 300 },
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
    prompt: "Run a multi-task Session for the Subagent tree.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);

  await page.goto(`${daemon.url}/#/sessions/${session.id}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("subagent-tree").waitFor({ timeout: 60_000 });

  // Watch the tree move live: poll the nodes until the three Subagents are
  // there and completed, remembering every status seen on the way.
  const seen = new Map<string, Set<string>>();
  const observedCounts: number[] = [];
  await waitFor(
    "the Subagent tree to fill in and complete",
    async () => {
      const nodes = await page.locator('[data-testid="subagent-node"]').evaluateAll((elements) =>
        elements.map((element) => ({
          id: element.getAttribute("data-subagent-id") ?? "",
          status: element.getAttribute("data-status") ?? "",
          parent: element.getAttribute("data-parent") ?? "",
          integration: element.getAttribute("data-integration") ?? "",
        })),
      );
      observedCounts.push(nodes.length);
      for (const node of nodes) {
        const set = seen.get(node.id) ?? new Set<string>();
        set.add(node.status);
        seen.set(node.id, set);
      }
      if (nodes.length !== 3) return null;
      // sa-1 is a batch of one: it integrates before its outcome comes back,
      // and its own batch's Integration is a store write after its status is
      // `completed`. Wait for that write too so a slow host cannot read
      // `data-integration` in between.
      return nodes.every(
        (node) => node.status === "completed" && (node.id !== "sa-1" || node.integration !== "none"),
      )
        ? nodes
        : null;
    },
    { timeoutMs: 60_000, intervalMs: 50 },
  );
  assert.ok(observedCounts.length > 1, "the tree was polled while it grew");
  assert.ok(
    [...seen.values()].some((statuses) => statuses.has("worker_working") || statuses.has("reviewer_reviewing")),
    `the page showed a Subagent's live state on the way (saw ${JSON.stringify([...seen].map(([id, set]) => [id, [...set]]))})`,
  );

  // The final tree: sa-1 and sa-2 under the root, sa-2-1 nested under sa-2.
  const sa1 = page.locator('[data-testid="subagent-node"][data-subagent-id="sa-1"]');
  assert.equal(await sa1.getAttribute("data-parent"), "");
  assert.equal(await sa1.getAttribute("data-depth"), "1");
  assert.equal(await sa1.getAttribute("data-workflow"), "one-shot");
  assert.equal(await sa1.getAttribute("data-status"), "completed");
  assert.equal(await sa1.getAttribute("data-integration"), "applied");
  assert.equal(await sa1.locator('[data-testid="subagent-workflow"]').first().textContent(), "one-shot");
  assert.equal(await sa1.locator('[data-testid="subagent-verdict"]').first().textContent(), "Reviewer's verdict: sa-1 verdict");
  assert.equal(await sa1.locator('[data-testid="subagent-report"]').first().textContent(), "Note report.");
  assert.equal(await sa1.locator('[data-testid="subagent-result-summary"]').first().textContent(), "note done");
  assert.deepEqual(
    await sa1
      .locator('[data-testid="subagent-agent-link"]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-agent-key"))),
    ["sa-1.worker", "sa-1.reviewer"],
  );

  const sa2 = page.locator('[data-testid="subagent-node"][data-subagent-id="sa-2"]');
  assert.equal(await sa2.getAttribute("data-parent"), "");
  assert.equal(await sa2.getAttribute("data-workflow"), "multi-task");
  assert.equal(await sa2.getAttribute("data-status"), "completed");
  assert.equal(await sa2.locator('[data-testid="subagent-verdict"]').first().textContent(), "Reviewer's verdict: sa-2 verdict");

  // The nested tree: sa-2-1 lives inside sa-2's children list.
  const nested = sa2.locator(
    '[data-testid="subagent-children"] [data-testid="subagent-node"][data-subagent-id="sa-2-1"]',
  );
  assert.equal(await nested.count(), 1, "sa-2-1 is rendered inside sa-2's children");
  assert.equal(await nested.getAttribute("data-parent"), "sa-2");
  assert.equal(await nested.getAttribute("data-depth"), "2");
  assert.equal(await nested.getAttribute("data-status"), "completed");
  assert.equal(await nested.locator('[data-testid="subagent-verdict"]').first().textContent(), "Reviewer's verdict: sa-2-1 verdict");
  assert.equal(await nested.locator('[data-testid="subagent-report"]').first().textContent(), "Grandchild report.");
  assert.equal(await page.locator('[data-testid="subagent-node"]').count(), 3);

  // A Subagent's own Agent link opens the nested Agent's transcript page.
  const reviewerLink = sa1.locator('[data-testid="subagent-agent-link"][data-agent-key="sa-1.reviewer"]');
  await reviewerLink.click();
  await page.getByTestId("transcript-window").waitFor({ timeout: 60_000 });
  await waitFor(
    "the nested Agent's transcript to show its entries",
    async () => ((await page.getByTestId("transcript-entry").count()) > 0 ? true : null),
    { timeoutMs: 60_000, intervalMs: 100 },
  );
  await page.getByText("sa-1 verdict").first().waitFor({ timeout: 60_000 });
  assert.ok(page.url().includes(`#/sessions/${session.id}/agents/sa-1.reviewer`), `the route is the nested Agent's: ${page.url()}`);
});
