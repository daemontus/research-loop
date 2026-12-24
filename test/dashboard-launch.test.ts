/**
 * The launch page: its address fills the form in from a Project, an epic and
 * the approval toggle reach the API, and the header's navigation wraps on a
 * phone. The launch itself is answered by a stub, so no Session runs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";

import { completeSetup, postJson, startDaemonProcess } from "./helpers/daemon.ts";

test("the launch page takes a Project from its address and launches an epic without Final approval", async (t) => {
  const daemon = await startDaemonProcess({ env: {} });
  t.after(() => daemon.stop());
  await completeSetup(daemon);
  const created = await postJson(`${daemon.url}/api/projects`, daemon.token, {
    id: "widget",
    name: "Widgets",
    repo: { url: "https://github.com/example/widgets" },
    model: "faux/m1",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
  const launches: Array<Record<string, unknown>> = [];
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() !== "POST") return await route.continue();
    launches.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ status: 400, json: { error: { code: "epic_not_found", message: "no open issue has the label" } } });
  });
  await page.goto(`${daemon.url}/#/launch/widget`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();

  await page.getByTestId("launch-project-note").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("launch-project").inputValue(), "widget");
  assert.equal(await page.getByTestId("launch-model").inputValue(), "faux/m1");
  assert.equal(await page.getByTestId("nav-launch").getAttribute("aria-current"), "page");
  // The Project has no identity, so a mention starts nothing: the form says so and still launches.
  await page.locator('[data-testid="readiness-problem"][data-check="mentions"]').waitFor({ timeout: 60_000 });

  assert.equal(await page.getByTestId("launch-epic").count(), 0, "only the multi-task Workflow runs an epic");
  await page.getByTestId("launch-workflow").selectOption("multi-task");
  await page.getByTestId("launch-epic").fill("m3-github");
  await page.getByTestId("launch-auto-approve").check();
  await page.getByTestId("launch-prompt").fill("Run the epic.");
  await page.getByRole("button", { name: "Launch", exact: true }).click();
  await page.getByText("no open issue has the label").waitFor({ timeout: 60_000 });
  assert.equal(launches.length, 1);
  const [body] = launches;
  assert.equal(body?.epic, "m3-github");
  assert.equal(body?.workflow, "multi-task");
  assert.equal(body?.autoApproveFinal, true);
  assert.equal(body?.project, "widget");

  // Every page is reachable without scrolling sideways, and Sessions is first.
  assert.equal(await page.locator(".nav a").first().textContent(), "Sessions");
  const [scroll, client] = (await page.evaluate(
    "[document.documentElement.scrollWidth, document.documentElement.clientWidth]",
  )) as [number, number];
  assert.ok(scroll <= client, `the page is ${scroll} px wide in a ${client} px window`);
});

test("a list the launch page cannot read is an error on the page, not an empty list", async (t) => {
  const daemon = await startDaemonProcess({ env: {} });
  t.after(() => daemon.stop());
  await completeSetup(daemon);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/api/skills", (route) =>
    route.fulfill({ status: 500, json: { error: { code: "internal", message: "the library is on fire" } } }),
  );
  await page.goto(`${daemon.url}/#/agents`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByText("The skills could not be read: the library is on fire").waitFor({ timeout: 60_000 });
  await page.getByTestId("nav-launch").click();
  await page.getByText("The skills could not be read: the library is on fire").waitFor({ timeout: 60_000 });
});
