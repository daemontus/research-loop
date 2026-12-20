/**
 * The synthetic 20 000-entry transcript in Chromium (ticket 11): the Agent
 * transcript page opens on the newest page of a huge transcript and stays
 * responsive while scrolling.
 *
 * The Session is seeded directly into a temporary data directory with the
 * daemon's own store and transcript writer (no HTTP endpoint, no Podman
 * Container), then a real daemon serves it. The measured numbers and the
 * thresholds are recorded in `docs/v2/PROGRESS.md`; they are sanity bounds on
 * a shared host, not a benchmark.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { removeTestHome, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { seedCompletedSession } from "./helpers/seed.ts";

/** Thresholds: documented in docs/v2/PROGRESS.md (hardware caveat there too). */
const THRESHOLDS = {
  /** Cold page load (navigation + bundle + REST pages + first painted rows), ms. */
  firstRenderMs: 4000,
  /** One older page (200 entries) fetched by cursor and rendered after scrolling to the top, ms. */
  olderPageMs: 2000,
  /** Average of 20 scroll steps, each awaited two animation frames, ms. */
  scrollStepAvgMs: 200,
  /** Slowest of the 20 scroll steps, ms. */
  scrollStepMaxMs: 600,
  /** Transcript rows in the DOM at any time; the transcript has 20 000 entries. */
  maxRenderedRows: 80,
};

test("the 20k-entry transcript page opens fast and stays windowed while scrolling", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-transcript-20k-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const seeded = seedCompletedSession(home, {
    prompt: "A synthetic Session whose worker transcript holds 20 000 entries.",
    transcripts: [
      { slot: "worker", role: "worker", count: 20_000 },
      { slot: "reviewer", role: "reviewer", count: 5, text: (seq) => `reviewer entry ${seq}` },
    ],
  });
  const daemon = await startDaemonProcess({ home });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  t.after(async () => {
    await browser?.close();
    await daemon.stop();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  browser = await chromium.launch();
  const chromiumVersion = browser.version();
  const page = await browser.newPage();
  await page.addInitScript({
    content: `window.localStorage.setItem("pat-a-mat.token", ${JSON.stringify(daemon.token)});`,
  });

  // Time to first render: a cold navigation straight to the transcript route,
  // until the newest page is loaded and its last entry is painted.
  const startedAt = performance.now();
  await page.goto(`${daemon.url}/#/sessions/${seeded.id}/agents/worker`, { waitUntil: "domcontentloaded" });
  const window = page.getByTestId("transcript-window");
  await page.locator('[data-testid="transcript-window"][data-loaded="true"]').waitFor({ timeout: 30_000 });
  await page
    .locator('[data-testid="transcript-entry"][data-seq="20000"]')
    .first()
    .waitFor({ timeout: 30_000 });
  const firstRenderMs = Math.round(performance.now() - startedAt);

  // Only the newest page is in memory and only the visible rows are in the DOM.
  assert.equal(await window.getAttribute("data-last-seq"), "20000");
  assert.equal(await window.getAttribute("data-first-seq"), "19801", "the newest page holds the last 200 entries");
  const renderedRows = await page.getByTestId("transcript-entry").count();
  assert.ok(
    renderedRows <= THRESHOLDS.maxRenderedRows,
    `${renderedRows} rows are in the DOM for a 20 000-entry transcript (at most ${THRESHOLDS.maxRenderedRows})`,
  );
  assert.ok(
    firstRenderMs <= THRESHOLDS.firstRenderMs,
    `first render took ${firstRenderMs} ms (threshold ${THRESHOLDS.firstRenderMs} ms)`,
  );

  // One older page: scroll to the top; the page fetches 200 entries with
  // `before=<first seq>` and prepends them.
  const olderStart = performance.now();
  await page.evaluate("document.querySelector('[data-testid=\"transcript-window\"]').scrollTop = 0");
  await waitFor(
    "the first older page to load",
    async () => {
      const first = await window.getAttribute("data-first-seq");
      return first === "19601" ? first : null;
    },
    { intervalMs: 5 },
  );
  const olderPageMs = Math.round(performance.now() - olderStart);

  // Five more older pages in a row, each measured; the reading position is
  // kept while the list grows. The rendered rows stay windowed.
  const olderPages: number[] = [];
  let maxRowsSeen = renderedRows;
  let expectedFirst = 19_601;
  for (let index = 0; index < 5; index += 1) {
    expectedFirst -= 200;
    const before = performance.now();
    await page.evaluate("document.querySelector('[data-testid=\"transcript-window\"]').scrollTop = 0");
    await waitFor(
      `older page down to seq ${expectedFirst}`,
      async () => {
        const first = await window.getAttribute("data-first-seq");
        return first === String(expectedFirst) ? first : null;
      },
      { intervalMs: 5 },
    );
    olderPages.push(Math.round(performance.now() - before));
    maxRowsSeen = Math.max(maxRowsSeen, await page.getByTestId("transcript-entry").count());
  }

  // Scroll responsiveness: 20 scroll steps of 700 px up, each awaited two
  // animation frames, measured inside the page.
  const scroll = (await page.evaluate(`(async () => {
    const el = document.querySelector('[data-testid="transcript-window"]');
    const nextFrame = () => new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, 120);
    });
    const steps = [];
    let maxRows = 0;
    for (let index = 0; index < 20; index += 1) {
      const started = performance.now();
      el.scrollTop = Math.max(0, el.scrollTop - 700);
      await nextFrame();
      steps.push(performance.now() - started);
      maxRows = Math.max(maxRows, document.querySelectorAll('[data-testid="transcript-entry"]').length);
    }
    return { steps, maxRows, scrollTop: el.scrollTop };
  })()`)) as { steps: number[]; maxRows: number; scrollTop: number };
  maxRowsSeen = Math.max(maxRowsSeen, scroll.maxRows);
  const avgStep = Math.round((scroll.steps.reduce((sum, step) => sum + step, 0) / scroll.steps.length) * 10) / 10;
  const maxStep = Math.round(Math.max(...scroll.steps) * 10) / 10;

  assert.ok(
    olderPageMs <= THRESHOLDS.olderPageMs,
    `one older page took ${olderPageMs} ms (threshold ${THRESHOLDS.olderPageMs} ms)`,
  );
  for (const [index, ms] of olderPages.entries()) {
    assert.ok(ms <= THRESHOLDS.olderPageMs, `older page ${index + 2} took ${ms} ms`);
  }
  assert.ok(
    avgStep <= THRESHOLDS.scrollStepAvgMs,
    `average scroll step ${avgStep} ms (threshold ${THRESHOLDS.scrollStepAvgMs} ms)`,
  );
  assert.ok(maxStep <= THRESHOLDS.scrollStepMaxMs, `slowest scroll step ${maxStep} ms (threshold ${THRESHOLDS.scrollStepMaxMs} ms)`);
  assert.ok(
    maxRowsSeen <= THRESHOLDS.maxRenderedRows,
    `${maxRowsSeen} rows in the DOM at most (threshold ${THRESHOLDS.maxRenderedRows})`,
  );

  // The measured numbers go into the test output (and docs/v2/PROGRESS.md).
  const measured = {
    chromium: chromiumVersion,
    firstRenderMs,
    olderPageMs,
    olderPages,
    scrollStepAvgMs: avgStep,
    scrollStepMaxMs: maxStep,
    renderedRows: maxRowsSeen,
    transcriptEntries: 20_000,
  };
  t.diagnostic(`20k transcript measurements: ${JSON.stringify(measured)}`);
  console.log(`20k transcript measurements: ${JSON.stringify(measured)}`);
});
