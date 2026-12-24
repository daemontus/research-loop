/**
 * The Dashboard's Providers page in a real browser: the Operator adds a
 * catalog Provider with an API key, the key is masked afterwards, the limits
 * and a model's metadata are edited, and the launch form offers the Provider
 * and its models.
 *
 * Nothing here launches a Session on a catalog Provider: the Provider the test
 * adds is never called. The browser is Playwright's Chromium.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { getJson, postJson, startDaemonProcess, waitFor, completeSetup } from "./helpers/daemon.ts";
import { maskKey } from "../src/secrets/secrets-file.ts";

const KEY = "sk-ant-api03-BROWSER-SENTINEL-key-4321";

test("the Dashboard adds a Provider, masks its key and offers it in the launch form", async (t) => {
  const daemon = await startDaemonProcess();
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

  // The launch form offers the Providers the API reports, starting with the
  // built-in faux Provider. The select holds a "(no Provider configured)"
  // placeholder until the list lands, so wait for a real Provider option.
  await page.getByTestId("nav-launch").click();
  const providerSelect = page.getByTestId("launch-provider");
  await waitFor("the Provider choice to be filled", async () =>
    (await providerSelect.locator('option[value="faux"]').count()) === 1 ? true : null,
  );
  assert.match((await providerSelect.locator("option").first().textContent()) ?? "", /faux/);

  // Go to the Providers page and add a catalog Provider with a key.
  await page.getByTestId("nav-providers").click();
  await page.getByTestId("provider-kind-select").waitFor({ timeout: 60_000 });
  await page.getByTestId("provider-kind-select").selectOption("catalog");
  await waitFor("the catalog to load", async () =>
    (await page.getByTestId("provider-catalog-id").locator("option").count()) > 1 ? true : null,
  );
  await page.getByTestId("provider-catalog-id").selectOption("anthropic");
  await page.getByTestId("provider-api-key").fill(KEY);
  assert.equal(await page.getByTestId("provider").count(), 1, "only the faux Provider is listed so far");
  await page.getByTestId("save-provider").click();

  // The new Provider appears, with its key masked and never in full.
  const anthropic = page.locator('[data-testid="provider"][data-provider-id="anthropic"]');
  await anthropic.waitFor({ timeout: 60_000 });
  assert.match((await anthropic.getByTestId("provider-name").textContent()) ?? "", /Anthropic/);
  assert.match((await anthropic.getByTestId("provider-kind").textContent()) ?? "", /catalog/);
  const masked = (await anthropic.getByTestId("provider-key-mask").textContent()) ?? "";
  assert.equal(masked.trim(), maskKey(KEY), "the Dashboard shows the masked key");
  assert.ok(!masked.includes(KEY), "and never the key itself");
  assert.equal((await page.content()).includes(KEY), false, "the key is nowhere in the page");

  // Editing the Provider: the same key state, and the secrets file on disk.
  await anthropic.getByRole("button", { name: "Edit" }).click();
  const editor = page.getByTestId("provider-editor");
  await editor.waitFor({ timeout: 60_000 });
  assert.match((await editor.getByTestId("provider-key-state").textContent()) ?? "", /••••4321/);

  // Limits: a concurrency cap and a request budget.
  await editor.getByTestId("limits-concurrency").fill("2");
  await editor.getByTestId("limits-budget-requests").fill("50");
  await editor.getByTestId("limits-budget-window").fill("60000");
  await editor.getByTestId("save-provider-limits").click();
  await waitFor("the concurrency cap to be shown", async () =>
    ((await anthropic.textContent()) ?? "").includes("2 at once") ? true : null,
  );
  assert.match((await anthropic.textContent()) ?? "", /50 per 60000 ms/);
  const stored = (await getJson(`${daemon.url}/api/providers/anthropic`, daemon.token)).body as {
    limits: { concurrency: number; requestBudget: { requests: number; windowMs: number } };
  };
  assert.equal(stored.limits.concurrency, 2);
  assert.deepEqual(stored.limits.requestBudget, { requests: 50, windowMs: 60000 });

  // Model metadata: pin a context window, then see it marked as pinned.
  const firstModel = editor.getByTestId("provider-model").first();
  const modelId = (await firstModel.getAttribute("data-model-id")) ?? "";
  assert.notEqual(modelId, "");
  await firstModel.getByRole("button", { name: "Edit" }).click();
  await firstModel.getByTestId("model-context-window").fill("4096");
  await firstModel.getByTestId("save-model-metadata").click();
  await waitFor("the pinned context window to be shown", async () =>
    ((await firstModel.textContent()) ?? "").includes("context 4096") ? true : null,
  );
  assert.equal(await firstModel.getByTestId("model-pinned").count(), 1);
  const model = (await getJson(`${daemon.url}/api/providers/anthropic`, daemon.token)).body as {
    models: Array<{ id: string; contextWindow: number | null; overrides: string[] }>;
  };
  assert.deepEqual(
    model.models.find((entry) => entry.id === modelId)?.overrides,
    ["contextWindow"],
  );

  // Replacing the key from the page masks the new one and leaves the old one gone.
  await editor.getByTestId("provider-key-input").fill("sk-ant-api03-ROTATED-9876");
  await editor.getByTestId("save-provider-key").click();
  await waitFor("the new mask", async () =>
    ((await anthropic.getByTestId("provider-key-mask").textContent()) ?? "").includes("••••9876") ? true : null,
  );
  assert.equal((await page.content()).includes(KEY), false);
  assert.equal((await page.content()).includes("ROTATED-9876"), false);
  const secrets = fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8");
  assert.equal(secrets.includes("ROTATED-9876"), true, "the new key is in the secrets file");
  assert.equal(secrets.includes(KEY), false, "and the old one is gone");

  // The launch form now offers the Provider and its models.
  await page.getByTestId("nav-sessions").click();
  await page.getByTestId("nav-launch").click();
  await page.getByTestId("launch-provider").waitFor({ timeout: 60_000 });
  await waitFor("the new Provider in the launch form", async () =>
    (await page.getByTestId("launch-provider").locator('option[value="anthropic"]').count()) === 1 ? true : null,
  );
  await page.getByTestId("launch-provider").selectOption("anthropic");
  await waitFor("the model suggestions", async () =>
    (await page.locator("#launch-model-options option").count()) > 0 ? true : null,
  );
  assert.equal(
    await page.getByTestId("launch-model").inputValue(),
    `anthropic/${modelId}`,
    "choosing a Provider offers its first model",
  );
  const suggestions = await page
    .locator("#launch-model-options option")
    .evaluateAll((options) => options.map((option) => option.getAttribute("value") ?? ""));
  assert.ok(suggestions.includes(`anthropic/${modelId}`), `the model dropdown is fed by the API: ${suggestions.join()}`);
  assert.equal((await page.content()).includes("ROTATED-9876"), false, "still no key in the page");

  // Deleting the Provider from the page leaves only the built-in faux Provider.
  await page.getByTestId("nav-providers").click();
  const doomed = page.locator('[data-testid="provider"][data-provider-id="anthropic"]');
  await doomed.waitFor({ timeout: 60_000 });
  await doomed.getByTestId("delete-provider").click();
  await waitFor("the Provider to be gone", async () =>
    (await page.locator('[data-testid="provider"][data-provider-id="anthropic"]').count()) === 0 ? true : null,
  );
  assert.equal(await page.getByTestId("provider").count(), 1, "only the faux Provider is left");
  const listed = await getJson(`${daemon.url}/api/providers`, daemon.token);
  assert.deepEqual(
    (listed.body as { providers: Array<{ id: string }> }).providers.map((provider) => provider.id),
    ["faux"],
  );
  assert.equal(fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8").includes("ROTATED"), false);
});

test("the Dashboard shows an Agent as queued while a Provider limit holds its request back", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        worker: [{ text: "Working.", delayMs: 2500, toolCalls: [{ name: "submit_result", arguments: { summary: "s", report: "r" } }] }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] }],
      },
    }),
  );
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const browser = await chromium.launch();
  t.after(() => browser.close());

  // One request at a time, set through the API before the Operator looks.
  const response = await fetch(`${daemon.url}/api/providers/faux/limits`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${daemon.token}` },
    body: JSON.stringify({ concurrency: 1 }),
  });
  assert.equal(response.status, 200, await response.clone().text());

  const first = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "the first Session",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  const second = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "the second Session",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  const secondId = (second.body as { id: string }).id;
  assert.equal(first.status, 201);

  const page = await browser.newPage();
  await page.goto(`${daemon.url}/#/sessions/${secondId}`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();

  // The Session page shows the waiting Agent as queued.
  const queued = page.getByTestId("agent-status-worker");
  await queued.waitFor({ timeout: 60_000 });
  await waitFor("the worker's badge to say queued", async () =>
    (await queued.textContent())?.trim() === "queued" ? true : null,
  );
  assert.equal(((await queued.textContent()) ?? "").trim(), "queued");
  assert.match((await queued.getAttribute("class")) ?? "", /status-queued/);
});
