/**
 * The first-run setup flow in a real browser (ticket 17).
 *
 * A fresh data directory leads to the setup flow: the Podman check, the first
 * Provider, the first Environment, the optional Git identity step (ticket 30: it links to
 * the Identities page) and a finish button. Finishing it opens the overview; a reload and a second daemon on the
 * same data directory go straight to the overview. A data directory whose
 * Podman check fails shows the remediation and still lets the Operator finish
 * or skip.
 *
 * The catalog Provider this test adds has a fake key and is never called: no
 * Session is launched on it. The browser is Playwright's Chromium.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";

import type { SetupStatus } from "../src/schema.ts";
import { getJson, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";

const FAKE_KEY = "sk-ant-api03-SETUP-BROWSER-SENTINEL-9876";

async function setupStatus(daemon: DaemonHandle): Promise<SetupStatus> {
  const response = await getJson(`${daemon.url}/api/setup`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as SetupStatus;
}

async function unlock(page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>["newPage"]>>, daemon: DaemonHandle): Promise<void> {
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
}

test("a fresh data directory leads to the setup flow, and finishing it opens the overview", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const browser = await chromium.launch().catch((error: unknown) => {
    throw new Error(
      `Chromium for Playwright could not start. Run \`npx playwright install chromium\` once. ${String(error)}`,
    );
  });
  t.after(() => browser.close());
  const page = await browser.newPage();

  await unlock(page, daemon);

  // The page goes to the setup flow by itself: nothing is configured yet.
  const wizard = page.getByTestId("setup-wizard");
  await wizard.waitFor({ timeout: 60_000 });
  assert.equal(new URL(page.url()).hash, "#/setup", "the page redirected to the setup flow");
  await waitFor("the setup steps to render", async () =>
    (await page.getByTestId("setup-step").count()) === 4 ? true : null,
  );
  const step = (id: string): ReturnType<typeof page.locator> => page.locator(`[data-testid="setup-step"][data-step-id="${id}"]`);
  assert.equal(await step("provider").getAttribute("data-done"), "false");
  assert.equal(await step("environment").getAttribute("data-done"), "false");
  assert.equal(await step("git-identity").getAttribute("data-optional"), "true");

  // The Podman check passed on this host and says so.
  const podman = page.getByTestId("setup-podman");
  assert.equal(await podman.getAttribute("data-ok"), "true");
  assert.match((await page.getByTestId("setup-podman-summary").textContent()) ?? "", /Podman \d+\.\d+/);
  assert.equal(await page.getByTestId("setup-podman-check").count(), 5, "every check is listed");
  assert.equal(await page.getByTestId("setup-podman-error").count(), 0, "and no failure is reported");

  // The optional Git identity step says where to add one (ticket 30's Identities page).
  assert.match((await page.getByTestId("setup-git-identity-note").textContent()) ?? "", /No Git identity yet/);
  assert.match((await page.getByTestId("setup-git-identity-note").textContent()) ?? "", /Identities page/);
  assert.equal(await page.getByTestId("setup-git-identity-step").count(), 1);
  assert.equal(await page.getByTestId("setup-git-identity-step").getAttribute("data-done"), "false");
  assert.equal(
    await page.getByTestId("setup-git-identity-link").getAttribute("href"),
    "#/identities",
    "the step links to the Identities page, where an identity is created",
  );

  // Step 2: add the first Provider — a catalog Provider with its API key.
  await page.getByTestId("setup-provider-id").selectOption("anthropic");
  await page.getByTestId("setup-provider-key").fill(FAKE_KEY);
  await page.getByTestId("setup-add-provider").click();
  await page.getByTestId("setup-provider-done").waitFor({ timeout: 60_000 });
  const pageText = await page.content();
  assert.equal(pageText.includes(FAKE_KEY), false, "the key is write-only: it is nowhere in the page");
  assert.equal(await step("provider").getAttribute("data-done"), "true");
  // The key is in the owner-only secrets file, masked in the API.
  const providers = (await getJson(`${daemon.url}/api/providers`, daemon.token)).body as {
    providers: Array<{ id: string; hasKey: boolean; keyMask: string | null }>;
  };
  const anthropic = providers.providers.find((provider) => provider.id === "anthropic");
  assert.equal(anthropic?.hasKey, true);
  assert.ok((anthropic?.keyMask ?? "").endsWith("9876"), `the key is masked (${anthropic?.keyMask ?? "null"})`);

  // Step 3: build the first Environment, with its log streamed into the page.
  await page.getByTestId("setup-build-environment").click();
  await page.getByTestId("setup-environment-done").waitFor({ timeout: 120_000 });
  assert.match((await page.getByTestId("setup-build-log").textContent()) ?? "", /pat-a-mat/);
  assert.equal(await step("environment").getAttribute("data-done"), "true");

  // Finish: the flow is recorded and the page opens the overview.
  await page.getByTestId("setup-finish").click();
  await page.getByTestId("sessions-empty").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("setup-wizard").count(), 0, "the setup flow is gone");
  assert.equal(new URL(page.url()).hash, "#/", "the page is on the overview");
  const finished = await setupStatus(daemon);
  assert.equal(finished.needed, false);
  assert.ok(finished.completedAt !== null, "the completion was recorded");
  assert.equal(finished.skipped, false);
  assert.equal(finished.podmanOk, true, "the Podman outcome was recorded with it");
  assert.deepEqual(finished.missing, [], "every step but the optional one is done");

  // A reload goes straight to the overview: the flow is not shown again.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("sessions-empty").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("setup-wizard").count(), 0);
  assert.equal(new URL(page.url()).hash, "#/");

  // The Settings page can open the flow again, and it reports that setup is done.
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("open-setup-wizard").click();
  await page.getByTestId("setup-wizard").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("setup-wizard").getAttribute("data-needed"), "false");

  // A second daemon on the same (now configured) data directory skips the flow.
  const second = await startDaemonProcess({ home: daemon.home });
  t.after(() => second.stop());
  const page2 = await browser.newPage();
  await unlock(page2, second);
  await page2.getByTestId("sessions-empty").waitFor({ timeout: 60_000 });
  assert.equal(await page2.getByTestId("setup-wizard").count(), 0, "a configured data directory skips the flow");
  assert.equal(new URL(page2.url()).hash, "", "and stays on the overview");
});

test("a failing Podman check shows the remediation, and the Operator can still skip the flow", async (t) => {
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_PODMAN: "/nonexistent/pat-a-mat-podman" } });
  t.after(() => daemon.stop());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();

  await unlock(page, daemon);
  await page.getByTestId("setup-wizard").waitFor({ timeout: 60_000 });

  const podman = page.getByTestId("setup-podman");
  assert.equal(await podman.getAttribute("data-ok"), "false", "the failing check is reported");
  const failed = page.locator('[data-testid="setup-podman-check"][data-check-name="podman"]');
  assert.equal(await failed.getAttribute("data-ok"), "false");
  const remediation = (await failed.getByTestId("setup-podman-check-remediation").textContent()) ?? "";
  assert.match(remediation, /apt-get install podman/, "the remediation says how to install Podman");
  assert.match(remediation, /macOS/, "and how on macOS");
  assert.match((await page.getByTestId("setup-podman-error").textContent()) ?? "", /not ready/);
  // A passing check shows no remediation.
  const passing = page.locator('[data-testid="setup-podman-check"][data-check-name="rootless"]');
  assert.equal(await passing.getAttribute("data-ok"), "true");
  assert.equal(await passing.getByTestId("setup-podman-check-remediation").count(), 0);

  // The check can be retried from the page; it still fails, and the page says so again.
  await page.getByTestId("setup-podman-retry").click();
  await waitFor("the Podman check to run again", async () =>
    (await page.getByTestId("setup-podman-check").count()) === 5 ? true : null,
  );
  assert.equal(await podman.getAttribute("data-ok"), "false");

  // The failure does not block the Operator: skipping finishes the flow.
  await page.getByTestId("setup-skip").click();
  await page.getByTestId("sessions-empty").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("setup-wizard").count(), 0);

  const status = await setupStatus(daemon);
  assert.equal(status.needed, false, "the flow is not shown again");
  assert.equal(status.skipped, true);
  assert.equal(status.podmanOk, false, "the failing Podman check was recorded with the completion");
  assert.equal(status.podman.ok, false, "and the check still reports the failure");
  assert.ok(status.missing.includes("podman"), "the Podman step is still marked as missing");
});
