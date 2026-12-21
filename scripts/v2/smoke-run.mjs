#!/usr/bin/env node
/**
 * The M1 smoke run, performed for real (R1): one Factory daemon on a fresh
 * data directory, the **faux** Provider, and the Dashboard driven in Chromium
 * through the whole Operator path.
 *
 *   node scripts/v2/smoke-run.mjs [options]
 *
 *     --home <dir>       data directory to use (default: a fresh temp dir)
 *     --keep             keep the data directory and the screenshots
 *     --screenshots <d>  where to write the screenshots (default: <home>/../smoke-shots)
 *     --headful          show the browser
 *
 * What it does, in order — the same steps `docs/v2/smoke-test.md` describes for
 * a person clicking by hand:
 *
 *   1. start `pat-a-mat serve` with PAT_A_MAT_FAUX_SCRIPT pointing at a
 *      scripted faux conversation (slow enough to watch tokens stream);
 *   2. unlock the Dashboard with the token from `<home>/token`;
 *   3. first-run setup: the Podman check, a Provider with a dummy key, the
 *      default Environment built with its log streamed, the Git identity note,
 *      then "Finish setup";
 *   4. launch a one-shot Session from the launch form (model `faux/m1`), which
 *      opens straight to the Agent's transcript, and watch the entries arrive;
 *   5. pause it, see the paused badge and that nothing more arrives, resume it;
 *   6. give the Final approval and see the Session complete;
 *   7. export the Sandbox as a tar download;
 *   8. open the Session page by its deep link, see its Layers and disk use, and
 *      archive the Session (the git hazard warning comes first);
 *   9. look at the needs-you inbox and the notifications, and at the overview.
 *
 * No real LLM, no API key, no GitHub and no SMTP: the Provider key is a dummy
 * string and the faux Provider answers every request. Everything the run
 * creates (the daemon, its data directory, the Podman images it built or
 * pulled) is removed at the end unless `--keep` was given.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(REPO_ROOT, "bin", "pat-a-mat.ts");

function parseArgs(argv) {
  const options = { home: null, keep: false, screenshots: null, headful: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--keep") options.keep = true;
    else if (arg === "--headful") options.headful = true;
    else if (arg === "--home") options.home = argv[++index] ?? null;
    else if (arg === "--screenshots") options.screenshots = argv[++index] ?? null;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/v2/smoke-run.mjs [--home <dir>] [--keep] [--screenshots <dir>] [--headful]");
      process.exit(0);
    } else {
      console.error(`unknown option ${arg} (try --help)`);
      process.exit(2);
    }
  }
  return options;
}

/**
 * The scripted faux conversation. Two slow worker turns (the first writes a
 * file in the Sandbox so a real Container runs, the second submits the result)
 * and two reviewer turns (the reviewer reads the file, then accepts). The
 * pacing keeps a turn on screen for a few seconds, so partial tokens and the
 * pause control are visible in the Dashboard.
 */
const FAUX_SCRIPT = {
  tokensPerSecond: 18,
  agents: {
    worker: [
      {
        text: "I will write notes.txt in the Sandbox and then submit the result.",
        toolCalls: [
          {
            name: "write_file",
            arguments: { path: "notes.txt", content: "Smoke run: a file written by the fake worker.\n" },
          },
        ],
      },
      {
        text: "The file is written. Submitting the result now.",
        toolCalls: [
          {
            name: "submit_result",
            arguments: {
              summary: "Wrote notes.txt",
              report: "Wrote notes.txt in the Sandbox with one line of text. Nothing else was needed.",
              artifacts: ["notes.txt"],
            },
          },
        ],
      },
    ],
    reviewer: [
      {
        text: "Reading what the worker wrote.",
        toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }],
      },
      {
        text: "The file says what the worker reported. Accepting.",
        toolCalls: [{ name: "accept_result", arguments: { feedback: "notes.txt is right", verification: ["read notes.txt"] } }],
      },
    ],
  },
};

function log(step, detail) {
  console.log(`[${step}] ${detail}`);
}

function sh(command, args, options = {}) {
  return spawn(command, args, { encoding: "utf8", ...options });
}

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = sh(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    child.once("error", (error) => resolve({ code: 1, stdout, stderr: String(error) }));
  });
}

async function podmanImages() {
  const result = await run("podman", ["images", "--format", "{{.Repository}}:{{.Tag}}"]);
  return new Set(
    result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  );
}

async function removeWhatWeCreated(before) {
  const containers = await run("podman", ["ps", "-a", "--filter", "label=pat-a-mat=1", "--format", "{{.Names}}"]);
  for (const name of containers.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
    await run("podman", ["rm", "-f", "-t", "0", name]);
  }
  const after = await podmanImages();
  for (const image of after) {
    if (!before.has(image)) await run("podman", ["rmi", "-f", image]);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const workDir = options.home === null ? fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-smoke-")) : path.resolve(options.home);
  const home = options.home === null ? path.join(workDir, "home") : workDir;
  fs.mkdirSync(home, { recursive: true });
  const shotsDir = options.screenshots ?? path.join(path.dirname(home), "smoke-shots");
  fs.mkdirSync(shotsDir, { recursive: true });
  const scriptFile = path.join(path.dirname(home), "faux-script.json");
  fs.writeFileSync(scriptFile, `${JSON.stringify(FAUX_SCRIPT, null, 2)}\n`);

  const imagesBefore = await podmanImages();
  const env = { ...process.env, PAT_A_MAT_FAUX_SCRIPT: scriptFile };
  // Never let a real mail transport or a token from the caller leak in.
  delete env.PAT_A_MAT_MAIL_TRANSPORT;
  delete env.PAT_A_MAT_TOKEN;
  delete env.PAT_A_MAT_HOME;
  log("1 serve", `data directory ${home}`);

  const daemon = spawn(process.execPath, [CLI, "serve", "--home", home, "--port", "0"], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let daemonOutput = "";
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the daemon did not start:\n${daemonOutput}`)), 60_000);
    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      daemonOutput += text;
      for (const line of text.split("\n")) if (line.trim() !== "") console.log(`    daemon: ${line}`);
      const match = /^listening on (http:\/\/\S+)$/m.exec(daemonOutput);
      if (match !== null) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    daemon.stdout.on("data", onData);
    daemon.stderr.on("data", onData);
    daemon.once("exit", (code) => reject(new Error(`the daemon exited (${code}):\n${daemonOutput}`)));
  });
  const token = fs.readFileSync(path.join(home, "token"), "utf8").trim();
  log("1 serve", `listening on ${url}; the token is in ${path.join(home, "token")}`);

  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: !options.headful });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  page.setDefaultTimeout(120_000);
  let shot = 0;
  const screenshot = async (name) => {
    shot += 1;
    const file = path.join(shotsDir, `${String(shot).padStart(2, "0")}-${name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    return file;
  };
  const steps = [];
  const record = (step, observation) => {
    steps.push({ step, observation });
    console.log(`  -> ${step}: ${observation}`);
  };

  try {
    // -- unlock ------------------------------------------------------------
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.getByLabel("API token").fill(token);
    await page.getByRole("button", { name: "Unlock" }).click();
    await page.getByTestId("setup-wizard").waitFor();
    await screenshot("setup-podman");
    record("unlock", `the Dashboard asked for the token and opened the first-run setup (${page.url()})`);

    // -- first-run setup ---------------------------------------------------
    await page.getByTestId("setup-podman-summary").waitFor();
    const podmanCheck = (await page.getByTestId("setup-podman-check-detail").allTextContents())
      .map((line) => line.trim())
      .filter((line) => line !== "");
    record("setup: podman", `${(await page.getByTestId("setup-podman-summary").textContent())?.trim() ?? ""}`);
    for (const line of podmanCheck) console.log(`      check: ${line}`);

    const providerSelect = page.getByTestId("setup-provider-id");
    await providerSelect.waitFor();
    await providerSelect.selectOption("anthropic");
    await page.getByTestId("setup-provider-key").fill("sk-smoke-dummy-not-a-real-key");
    await page.getByTestId("setup-add-provider").click();
    await page.getByTestId("setup-provider-done").waitFor();
    record("setup: provider", (await page.getByTestId("setup-provider-done").textContent())?.trim() ?? "");

    await page.getByTestId("setup-build-environment").click();
    await page.getByTestId("setup-environment-done").waitFor();
    const buildLog = (await page.getByTestId("setup-build-log").textContent())?.trim().split("\n") ?? [];
    await screenshot("setup-done");
    record(
      "setup: environment",
      `built the default Environment; the build log's last line: ${JSON.stringify(buildLog.at(-1) ?? "")}`,
    );
    record("setup: git identity", (await page.getByTestId("setup-git-identity-note").textContent())?.trim() ?? "");

    await page.getByTestId("setup-finish").click();
    await page.getByTestId("launch-prompt").waitFor();
    record("setup: finish", `landed on the overview (${page.url()})`);

    // -- launch and watch ---------------------------------------------------
    await page.getByTestId("launch-prompt").fill("Write notes.txt in the Sandbox and submit the result.");
    await page.getByTestId("launch-model").fill("faux/m1");
    await page.getByRole("button", { name: "Launch", exact: true }).click();
    await page.getByTestId("transcript-window").waitFor();
    const sessionId = /#\/sessions\/([^/]+)\/agents\/([^/]+)/.exec(page.url())?.[1] ?? "";
    record("launch", `one-shot Session ${sessionId} opened straight to its Agent's transcript (${page.url()})`);

    // Partial tokens: the transcript shows a partial row while a turn streams.
    await page.getByTestId("transcript-partial").waitFor();
    await screenshot("transcript-streaming");
    record("watch", "partial tokens of the streaming turn are on screen");

    // The tool call files a real Container and writes the file.
    await page.getByTestId("transcript-entry").first().waitFor();
    await page.getByTestId("give-final-approval").waitFor();
    const entries = await page.getByTestId("transcript-entry").count();
    await screenshot("transcript-awaiting-approval");
    record("watch", `the turn finished: ${entries} transcript entries, and the Session is at awaiting_final_approval`);

    // -- the needs-you inbox while the Session waits ------------------------
    // The badge follows the `notification` event over the WebSocket, which is
    // raised just after the Session's status changes, so give it a moment.
    const badgeStarted = Date.now();
    let badge = "";
    while (Date.now() - badgeStarted < 15_000) {
      badge = (await page.getByTestId("inbox-badge-count").textContent())?.trim() ?? "";
      if (badge !== "0") break;
      await page.waitForTimeout(100);
    }
    record(
      "needs-you badge",
      `the header badge reads ${JSON.stringify(badge)} ${Date.now() - badgeStarted} ms after the Session reached awaiting_final_approval`,
    );
    const transcriptUrl = page.url();
    await page.goto(`${url}/#/inbox`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("inbox-item").first().waitFor();
    const itemTitle = (await page.getByTestId("inbox-item-title").first().textContent())?.trim() ?? "";
    await screenshot("inbox-item");
    record("inbox", `the inbox lists: ${JSON.stringify(itemTitle)}`);
    await page.goto(transcriptUrl, { waitUntil: "domcontentloaded" });
    await page.getByTestId("transcript-window").waitFor();

    // -- pause and resume ---------------------------------------------------
    await page.getByTestId("pause-session").click();
    await page.getByTestId("session-paused").waitFor();
    const pausedText = (await page.getByTestId("session-paused").textContent())?.trim() ?? "";
    const entriesWhilePaused = await page.getByTestId("transcript-entry").count();
    await screenshot("paused");
    record("pause", `paused badge shows ${JSON.stringify(pausedText)} with ${entriesWhilePaused} entries`);

    await page.getByTestId("resume-session").click();
    await page.getByTestId("session-paused").waitFor({ state: "detached" });
    record("resume", "the paused badge is gone");

    // -- Final approval -----------------------------------------------------
    await page.getByTestId("give-final-approval").waitFor();
    await page.getByTestId("give-final-approval").click();
    await page.locator('[data-testid="session-status"]', { hasText: /^completed$/ }).waitFor();
    await screenshot("completed");
    record("approve", "Final approval given; the Session is completed");

    // -- export -------------------------------------------------------------
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("export-session").click(),
    ]);
    const exportFile = path.join(shot === 0 ? shotsDir : path.dirname(home), "pat-a-mat-smoke-export.tar");
    await download.saveAs(exportFile);
    const exported = fs.statSync(exportFile);
    record("export", `${download.suggestedFilename()} -> ${exportFile} (${exported.size} bytes)`);

    // -- the Session page and the retention path ----------------------------
    await page.goto(`${url}/#/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("session-storage").waitFor();
    const layers = await page.getByTestId("layer-usage").count();
    await screenshot("session-page");
    record("session page", `${layers} Layers listed with their bytes`);

    await page.getByTestId("archive-session").click();
    await page.getByTestId("hazard-scan-summary").waitFor();
    const hazard = (await page.getByTestId("hazard-scan-summary").textContent())?.trim().replace(/\s+/g, " ") ?? "";
    await screenshot("retention-hazard-warning");
    record("archive: hazard scan", hazard);
    await page.getByTestId("confirm-archive").click();
    await page.getByTestId("session-archived-note").waitFor();
    await screenshot("archived");
    record("archive", (await page.getByTestId("session-archived-note").textContent())?.trim() ?? "");

    // -- the inbox, the notifications and the overview ----------------------
    await page.goto(`${url}/#/inbox`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("inbox-count").waitFor();
    const inboxCount = (await page.getByTestId("inbox-count").textContent())?.trim() ?? "";
    await screenshot("inbox");
    record("inbox", inboxCount);

    const notifications = await (await fetch(`${url}/api/notifications`, { headers: { Authorization: `Bearer ${token}` } })).json();
    record(
      "notifications",
      `${notifications.notifications.length} records: ${notifications.notifications
        .map((entry) => `${entry.kind}/${entry.delivery.status}`)
        .join(", ")}`,
    );

    await page.goto(`${url}/#/`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="session"]').first().waitFor();
    await screenshot("overview");
    record("overview", `the Session is listed with its status and ${(await page.getByTestId("session-archived").count()) ? "an archived badge" : "no archived badge"}`);
  } finally {
    await browser.close();
    daemon.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        daemon.kill("SIGKILL");
        resolve();
      }, 10_000);
      daemon.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (!options.keep) await removeWhatWeCreated(imagesBefore);
    else console.log(`kept: ${home}, ${shotsDir}`);
  }

  console.log("\nsmoke run steps:");
  for (const entry of steps) console.log(`  - ${entry.step}: ${entry.observation}`);
  if (!options.keep && options.home === null) fs.rmSync(workDir, { recursive: true, force: true });
}

main().catch((error) => {
  console.error(`smoke run failed: ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
