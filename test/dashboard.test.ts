/**
 * The Dashboard shell in a real browser: it loads through the daemon, shows
 * "Factory", and shows the daemon version once the Operator enters the token.
 *
 * The browser is Playwright's Chromium. Install it once with
 * `npx playwright install chromium`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { REPO_ROOT, startDaemonProcess } from "./helpers/daemon.ts";

const PACKAGE_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;

test("the Dashboard shell loads in the browser and shows Factory and the daemon version", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const browser = await chromium.launch().catch((error: unknown) => {
    throw new Error(
      `Chromium for Playwright could not start. Run \`npx playwright install chromium\` once. ${String(error)}`,
    );
  });
  t.after(() => browser.close());

  const page = await browser.newPage();
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });

  // The shell is served and rendered.
  await page.getByRole("heading", { name: "Factory" }).waitFor({ timeout: 60_000 });

  // The version only appears for an authenticated page: the token is never in a URL.
  assert.equal(await page.getByTestId("daemon-version").count(), 0, "no version before unlocking");
  assert.ok(!page.url().includes(daemon.token), "the token is not in the page URL");

  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();

  const version = page.getByTestId("daemon-version");
  await version.waitFor({ timeout: 60_000 });
  assert.equal((await version.textContent())?.trim(), `pat-a-mat ${PACKAGE_VERSION}`);

  // A reload keeps the Operator unlocked: the token is remembered by the page.
  await page.reload({ waitUntil: "domcontentloaded" });
  await version.waitFor({ timeout: 60_000 });
  assert.equal((await version.textContent())?.trim(), `pat-a-mat ${PACKAGE_VERSION}`);
  assert.ok(!page.url().includes(daemon.token), "the token is still not in the page URL");
});

test("the Dashboard refuses a wrong token", async (t) => {
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());

  const browser = await chromium.launch();
  t.after(() => browser.close());

  const page = await browser.newPage();
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill("pat_wrong-token");
  await page.getByRole("button", { name: "Unlock" }).click();

  await page.getByRole("alert").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("daemon-version").count(), 0, "no version with a wrong token");
});
