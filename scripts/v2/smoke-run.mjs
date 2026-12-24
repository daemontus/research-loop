#!/usr/bin/env node
/**
 * The smoke run (R1, extended in R2): one Factory daemon on a fresh data
 * directory, the **faux** Provider, and the Dashboard driven in Chromium
 * through the Operator path — the one-shot Session of Milestone 1, and the two
 * Milestone 2 flows: a **planned one-shot** Session (a Plan with a status per
 * task, an approved amendment, completion) and a **multi-task** Session whose
 * two parallel Subagents change the same file, so the second gets a
 * **Conflict** and the orchestrator proposes the bundled integration worker
 * (the implicit `integration` Tier) to resolve it.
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
 *   9. look at the needs-you inbox and the notifications, and at the overview;
 *  10. launch a **planned one-shot** Session from the form (a second faux
 *      script), watch its Plan on the Session page — tasks `pending`, then
 *      `in progress`, then `done`, an approved amendment taking it to version
 *      2 — and give the Final approval;
 *  11. make a small git repository, allow its parent as an Import root on the
 *      Settings page, launch a **multi-task** Session from it (a third faux
 *      script): two Subagents proposed in one call change `shared.txt` in
 *      parallel, the second gets a Conflict, the orchestrator gets both
 *      versions through the Conflict report and proposes the integration
 *      worker (`tier: "integration"`), which resolves the file and integrates;
 *      the Session completes after the Final approval and its flattened
 *      Sandbox holds the resolved file.
 *
 * No real LLM, no API key, no GitHub and no SMTP: the Provider key is a dummy
 * string and the faux Provider answers every request. Everything the run
 * creates (the daemon, its data directory, the Podman images it built or
 * pulled, the git repository) is removed at the end unless `--keep` was given
 * — and on a failure too.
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
 * The one-shot script (R1). Two slow worker turns (the first writes a file in
 * the Sandbox so a real Container runs, the second submits the result) and two
 * reviewer turns (the reviewer reads the file, then accepts). The pacing
 * keeps a turn on screen for a few seconds, so partial tokens and the pause
 * control are visible in the Dashboard.
 */
const ONE_SHOT_SCRIPT = {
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

const PLANNED_T1 = {
  id: "t1",
  title: "Write notes.txt",
  description: "Create /sandbox/notes.txt with a first line.",
  acceptanceCriteria: ["notes.txt exists in /sandbox", "it starts with `line one`"],
};
const PLANNED_T2 = {
  id: "t2",
  title: "Extend notes.txt",
  description: "Append a second line to notes.txt.",
  acceptanceCriteria: ["notes.txt has a second line `line two`"],
};

/**
 * The planned one-shot script (R2): the worker submits a Plan in two task
 * chunks, the reviewer approves it, the worker writes and completes the first
 * task, proposes an amendment to the second, writes and completes the second,
 * and each task is reviewed in a fresh Review view of its Checkpoint. The
 * small delays keep every stage of the Plan on the Session page long enough
 * to poll it.
 */
const PLANNED_SCRIPT = {
  agents: {
    worker: [
      { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "Write notes.txt, then extend it." } }] },
      { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [PLANNED_T1] } }], delayMs: 300 },
      { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [PLANNED_T2] } }] },
      { toolCalls: [{ name: "submit_plan", arguments: { note: "two tasks, in order" } }] },
      { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "line one\n" } }], delayMs: 600 },
      {
        toolCalls: [
          {
            name: "complete_task",
            arguments: {
              taskId: "t1",
              summary: "Created notes.txt",
              report: "Wrote /sandbox/notes.txt with line one and read it back.",
              artifacts: ["notes.txt"],
            },
          },
        ],
        delayMs: 900,
      },
      {
        toolCalls: [
          {
            name: "propose_plan_amendment",
            arguments: {
              reason: "the second task should check both lines",
              operations: [
                {
                  op: "modify",
                  taskId: "t2",
                  description: "Append a second line and check that notes.txt has both lines.",
                  acceptanceCriteria: ["notes.txt has a second line `line two`", "notes.txt has both lines"],
                },
              ],
            },
          },
        ],
        delayMs: 900,
      },
      { toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "line one\nline two\n" } }], delayMs: 600 },
      {
        toolCalls: [
          {
            name: "complete_task",
            arguments: {
              taskId: "t2",
              summary: "Extended notes.txt",
              report: "Appended line two and checked that notes.txt has both lines.",
              artifacts: ["notes.txt"],
            },
          },
        ],
        delayMs: 900,
      },
    ],
    reviewer: [
      { toolCalls: [{ name: "approve_plan", arguments: { feedback: "two clear tasks, in order" } }], delayMs: 500 },
      { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
      { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "line one is there", verification: ["read notes.txt"] } }] },
      { toolCalls: [{ name: "approve_amendment", arguments: { note: "checking both lines is worth it" } }], delayMs: 500 },
      { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
      { toolCalls: [{ name: "approve_task", arguments: { taskId: "t2", feedback: "both lines are there", verification: ["read notes.txt"] } }] },
    ],
  },
};

/**
 * The multi-task script with a parallel Conflict (R2): the orchestrator
 * proposes two Subagents in one call; both change shared.txt, so the second
 * (by proposal order, though it finishes first) gets a Conflict. The
 * orchestrator is handed both versions in the Conflict report and proposes
 * the bundled integration worker (`tier: "integration"`), which writes the
 * combined file; its reviewer accepts, it integrates, the Session's reviewer
 * accepts the orchestrator's result.
 */
const MULTI_TASK_SCRIPT = {
  agents: {
    orchestrator: [
      {
        toolCalls: [
          {
            name: "propose_subagent",
            arguments: {
              subagents: [
                { workflow: "one-shot", brief: "Make shared.txt say one." },
                { workflow: "one-shot", brief: "Make shared.txt say two." },
              ],
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: "propose_subagent",
            arguments: { subagents: [{
              workflow: "one-shot",
              brief:
                "Resolve the Integration Conflict on shared.txt. The Sandbox as it stands holds `one`. " +
                "The Subagent's version is `two`. Write both lines into shared.txt.",
              tier: "integration",
            }] },
          },
        ],
        delayMs: 600,
      },
      {
        toolCalls: [
          {
            name: "submit_result",
            arguments: {
              summary: "shared.txt resolved and integrated",
              report: "Two Subagents wrote shared.txt; the second's Checkpoint conflicted; an integration worker resolved it.",
              artifacts: ["shared.txt"],
            },
          },
        ],
      },
    ],
    // sa-1's worker is the slow one, so sa-2 (the conflicting child) finishes
    // first: the Integration order is proposal order, not finishing order.
    "sa-1.worker": [
      { toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "one\n" } }], delayMs: 1800 },
      { toolCalls: [{ name: "submit_result", arguments: { summary: "wrote one", report: "shared.txt now says one." } }] },
    ],
    "sa-1.reviewer": [
      { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
      { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-1 ok", verification: ["read shared.txt"] } }] },
    ],
    "sa-2.worker": [
      { toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "two\n" } }] },
      { toolCalls: [{ name: "submit_result", arguments: { summary: "wrote two", report: "shared.txt now says two." } }] },
    ],
    "sa-2.reviewer": [
      { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
      { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-2 ok", verification: ["read shared.txt"] } }] },
    ],
    // sa-3 is the integration worker: the bundled integration-worker
    // definition fills the child's worker Slot through the integration Tier.
    "sa-3.worker": [
      { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
      { toolCalls: [{ name: "write_file", arguments: { path: "shared.txt", content: "one\ntwo\n" } }] },
      {
        toolCalls: [
          {
            name: "submit_result",
            arguments: { summary: "shared.txt holds both lines", report: "Wrote one and two into shared.txt.", artifacts: ["shared.txt"] },
          },
        ],
      },
    ],
    "sa-3.reviewer": [
      { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
      { toolCalls: [{ name: "accept_result", arguments: { feedback: "sa-3 ok", verification: ["read shared.txt"] } }] },
    ],
    reviewer: [
      { toolCalls: [{ name: "read_file", arguments: { path: "shared.txt" } }] },
      {
        toolCalls: [
          { name: "accept_result", arguments: { feedback: "the resolution is right", verification: ["read shared.txt"] } },
        ],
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

/** Poll `check` until it returns a truthy value; throws with `what` on timeout. */
async function until(what, check, timeoutMs = 180_000, intervalMs = 100) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(
    `timed out after ${timeoutMs} ms waiting for ${what}${lastError === null ? "" : ` (last error: ${lastError.message})`}`,
  );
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

/**
 * Write a small git repository under `repoDir` with a tracked shared.txt and
 * a `.gitignore` for `target/`: the Sandbox source of the multi-task run.
 */
async function makeRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "shared.txt"), "seed\n");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "target/\n");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "-A"],
    ["-c", "user.name=pat-a-mat smoke run", "-c", "user.email=smoke@example.invalid", "commit", "-qm", "seed"],
  ]) {
    const result = await run("git", args, { cwd: repoDir, env: gitEnv });
    if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

/** Read a file out of a completed Session's flattened Sandbox Layer. */
function readFlattenedFile(home, sessionId, relative) {
  const sandbox = path.join(home, "sessions", sessionId, "sandbox");
  const state = JSON.parse(fs.readFileSync(path.join(sandbox, "store.json"), "utf8"));
  const stack = state.stack ?? [];
  if (stack.length !== 1) throw new Error(`the Sandbox stack is not one flattened Layer: ${JSON.stringify(stack)}`);
  return fs.readFileSync(path.join(sandbox, "layers", stack[0], "tree", ...relative.split("/")), "utf8");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const workDir = options.home === null ? fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-smoke-")) : path.resolve(options.home);
  const home = options.home === null ? path.join(workDir, "home") : workDir;
  fs.mkdirSync(home, { recursive: true });
  const shotsDir = options.screenshots ?? path.join(path.dirname(home), "smoke-shots");
  fs.mkdirSync(shotsDir, { recursive: true });
  const scriptFile = path.join(path.dirname(home), "faux-script.json");
  fs.writeFileSync(scriptFile, `${JSON.stringify(ONE_SHOT_SCRIPT, null, 2)}\n`);
  /** Point the same daemon at another script: the faux Provider reads the file at each launch. */
  const useScript = (script) => {
    fs.writeFileSync(scriptFile, `${JSON.stringify(script, null, 2)}\n`);
  };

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

  let browser = null;
  const steps = [];
  const record = (step, observation) => {
    steps.push({ step, observation });
    console.log(`  -> ${step}: ${observation}`);
  };
  try {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ headless: !options.headful });
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    page.setDefaultTimeout(120_000);
    let shot = 0;
    const screenshot = async (name) => {
      shot += 1;
      const file = path.join(shotsDir, `${String(shot).padStart(2, "0")}-${name}.png`);
      await page.screenshot({ path: file, fullPage: true });
      return file;
    };
    const sessionIdOfUrl = () => {
      const match = /#\/sessions\/([^/]+)/.exec(page.url());
      if (match === null) throw new Error(`the page is not on a Session: ${page.url()}`);
      return match[1];
    };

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
    await page.getByTestId("sessions-empty").waitFor();
    record("setup: finish", `landed on the overview (${page.url()})`);

    // -- launch and watch ---------------------------------------------------
    await page.getByTestId("nav-launch").click();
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
    const exportFile = path.join(path.dirname(home), "pat-a-mat-smoke-export.tar");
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

    const notifications = await (
      await fetch(`${url}/api/notifications`, { headers: { Authorization: `Bearer ${token}` } })
    ).json();
    record(
      "notifications",
      `${notifications.notifications.length} records: ${notifications.notifications
        .map((entry) => `${entry.kind}/${entry.delivery.status}`)
        .join(", ")}`,
    );

    await page.goto(`${url}/#/`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="session"]').first().waitFor();
    await screenshot("overview");
    record(
      "overview",
      `the Session is listed with its status and ${(await page.getByTestId("session-archived").count()) ? "an archived badge" : "no archived badge"}`,
    );

    // -- the planned one-shot Session (R2) ----------------------------------
    // The second Session reads the script file at its launch: point the same
    // daemon at the planned script, then launch from the form.
    useScript(PLANNED_SCRIPT);
    await page.getByTestId("nav-launch").click();
    await page.getByTestId("launch-prompt").waitFor();
    await page.getByTestId("launch-workflow").selectOption("planned-one-shot");
    await page.getByTestId("launch-slot-worker-definition").waitFor();
    await page.getByTestId("launch-prompt").fill("Write notes.txt, then extend it.");
    await page.getByTestId("launch-model").fill("faux/m1");
    await page.getByRole("button", { name: "Launch", exact: true }).click();
    await page.getByTestId("plan").waitFor();
    const plannedId = sessionIdOfUrl();
    if (!page.url().includes(`#/sessions/${plannedId}`) || page.url().includes("/agents/")) {
      throw new Error(`a planned one-shot Session should open its Session page, not skip it: ${page.url()}`);
    }
    record("planned: launch", `planned one-shot Session ${plannedId} opened its Session page with a Plan (${page.url()})`);

    const planText = async (testId) => (await page.getByTestId(testId).textContent({ timeout: 2000 }).catch(() => null))?.trim() ?? "";
    const taskStatus = async (taskId) =>
      await page.locator(`[data-testid="plan-task"][data-task-id="${taskId}"]`).getAttribute("data-status", { timeout: 2000 }).catch(() => null);

    // The Plan is approved and the worker is on t1 (`in progress`), t2 pending.
    await until("the Plan's first task to be in progress", async () =>
      (await taskStatus("t1")) === "in_progress" && (await taskStatus("t2")) === "pending" ? true : null,
    );
    const planHead = `${await planText("plan-title")} — ${await planText("plan-status")}, ${await planText("plan-version")}, ${await planText("plan-progress")}`;
    await screenshot("planned-plan-approved");
    record("planned: plan", planHead);

    // The reviewer approves t1: it is `done` and the worker moves on to t2.
    await until("task t1 to be done and t2 in progress", async () =>
      (await taskStatus("t1")) === "done" && (await taskStatus("t2")) === "in_progress" ? true : null,
    );
    record("planned: task", `task t1 is done; t2 is in progress (${await planText("plan-progress")})`);

    // The approved amendment takes the Plan to version 2 and edits t2, which
    // the Plan section shows with its new description.
    await until("the approved amendment to bump the Plan to version 2", async () =>
      (await planText("plan-version")) === "version 2" ? true : null,
    );
    const t2Description = (
      await page.locator('[data-testid="plan-task"][data-task-id="t2"] [data-testid="plan-task-description"]').textContent({ timeout: 2000 })
    )?.trim() ?? "";
    await screenshot("planned-amended");
    record("planned: amendment", `the Plan is ${await planText("plan-version")}; t2 now reads: ${JSON.stringify(t2Description)}`);

    // Both tasks done: the Session waits for the Final approval.
    await until("both tasks of the Plan to be done", async () =>
      (await taskStatus("t1")) === "done" && (await taskStatus("t2")) === "done" ? true : null,
    );
    const plannedProgress = await planText("plan-progress");
    await page.getByTestId("give-final-approval").waitFor();
    await screenshot("planned-done");
    record("planned: tasks", `both tasks are done (${plannedProgress}); the Session waits for the Final approval`);
    await page.getByTestId("give-final-approval").click();
    await page.locator('[data-testid="session-status"]', { hasText: /^completed$/ }).waitFor();
    record("planned: approve", "Final approval given; the planned Session is completed");

    // -- the multi-task Session with a parallel Conflict (R2) ---------------
    const rootsDir = path.join(workDir, "roots");
    const repoDir = path.join(rootsDir, "repo");
    await makeRepo(repoDir);
    // Allow the Import root on the Settings page (one absolute path per line).
    await page.goto(`${url}/#/settings`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("import-roots").waitFor();
    await page.getByTestId("import-roots").fill(rootsDir);
    await page.getByTestId("save-settings").click();
    await page.getByTestId("settings-saved").waitFor();
    await screenshot("settings-import-root");
    record("settings", `Import root saved: ${rootsDir}`);

    useScript(MULTI_TASK_SCRIPT);
    await page.goto(`${url}/#/`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("nav-launch").click();
    await page.getByTestId("launch-workflow").waitFor();
    await page.getByTestId("launch-workflow").selectOption("multi-task");
    await page.getByTestId("launch-slot-orchestrator-definition").waitFor();
    await page.getByTestId("launch-source").selectOption("host-path");
    await page.getByTestId("launch-host-path").fill(repoDir);
    await page.getByTestId("launch-prompt").fill("Have two Subagents edit shared.txt, and resolve the conflict.");
    await page.getByTestId("launch-model").fill("faux/m1");
    await page.getByRole("button", { name: "Launch", exact: true }).click();
    await page.getByTestId("subagent-tree").waitFor();
    const multiId = sessionIdOfUrl();
    record("multi-task: launch", `multi-task Session ${multiId} opened its Session page (${page.url()})`);

    // The tree fills in live: three Subagent nodes, every one completed.
    const nodeState = async (id) => {
      const node = page.locator(`[data-testid="subagent-node"][data-subagent-id="${id}"]`);
      return {
        count: await node.count().catch(() => 0),
        status: await node.getAttribute("data-status", { timeout: 1000 }).catch(() => null),
        integration: await node.getAttribute("data-integration", { timeout: 1000 }).catch(() => null),
      };
    };
    const [sa1, sa2, sa3] = await until(
      "the two parallel Subagents and the integration worker to complete and report their Integrations",
      async () => {
        const nodes = [await nodeState("sa-1"), await nodeState("sa-2"), await nodeState("sa-3")];
        const completed = nodes.every((node) => node.count === 1 && node.status === "completed");
        // A Subagent's record becomes `completed` when its own Workflow accepts
        // the work; the batch's Integration is recorded a moment later (a
        // separate write and a separate session event), so `data-integration`
        // is still its initial `none` for a moment. Wait for the condition the
        // assertions below read — every node completed **and** its Integration
        // outcome reported — rather than for the status alone.
        const reported = nodes.every((node) => node.integration !== null && node.integration !== "none");
        return completed && reported ? nodes : null;
      },
    );
    if (sa1.integration !== "applied") throw new Error(`sa-1 should have integrated: ${JSON.stringify(sa1)}`);
    if (sa2.integration !== "conflict") throw new Error(`sa-2 should have conflicted: ${JSON.stringify(sa2)}`);
    if (sa3.integration !== "applied") throw new Error(`sa-3 should have integrated: ${JSON.stringify(sa3)}`);
    const sa2Integration = (await page.locator('[data-testid="subagent-node"][data-subagent-id="sa-2"] [data-testid="subagent-integration"]').textContent())?.trim() ?? "";
    const sa3Tier = (await page.locator('[data-testid="subagent-node"][data-subagent-id="sa-3"] [data-testid="subagent-tier"]').textContent())?.trim() ?? "";
    if (!sa2Integration.includes("shared.txt")) throw new Error(`sa-2's Conflict should name shared.txt: ${sa2Integration}`);
    if (!sa3Tier.includes("integration")) throw new Error(`sa-3 should be the integration Tier's worker: ${sa3Tier}`);
    await screenshot("multi-task-conflict-resolved");
    record(
      "multi-task: tree",
      `sa-1 ${sa1.status}/${sa1.integration}, sa-2 ${sa2.status}/${sa2.integration} (${sa2Integration}), ` +
        `sa-3 ${sa3.status}/${sa3.integration} (${sa3Tier})`,
    );

    // The Conflict report is on disk where the orchestrator was handed it:
    // both versions of shared.txt.
    const reportDir = path.join(home, "sessions", multiId, "subagents", "sa-2");
    const reportName = fs.readdirSync(reportDir).find((name) => name.startsWith("conflict-"));
    if (reportName === undefined) throw new Error(`no Conflict report was written under ${reportDir}`);
    const reportText = fs.readFileSync(path.join(reportDir, reportName), "utf8");
    if (!reportText.includes("shared.txt") || !reportText.includes("two") || !reportText.includes("one")) {
      throw new Error(`the Conflict report should carry both versions:\n${reportText}`);
    }
    record("multi-task: conflict report", `${reportName}: both versions of shared.txt (${reportText.length} bytes)`);

    // The Session's reviewer accepted the orchestrator's result: the Session
    // waits for the Final approval; approve it and the Sandbox is flattened.
    await page.getByTestId("give-final-approval").waitFor();
    await page.getByTestId("give-final-approval").click();
    await page.locator('[data-testid="session-status"]', { hasText: /^completed$/ }).waitFor();
    await screenshot("multi-task-completed");
    const resolved = readFlattenedFile(home, multiId, "shared.txt");
    if (resolved !== "one\ntwo\n") throw new Error(`the resolved sandbox holds ${JSON.stringify(resolved)}`);
    record(
      "multi-task: approve",
      `Final approval given; the Session is completed and its Sandbox holds shared.txt = ${JSON.stringify(resolved)}`,
    );

    // -- the overview with all three Sessions -------------------------------
    await page.goto(`${url}/#/`, { waitUntil: "domcontentloaded" });
    await until("the overview to list the three Sessions", async () =>
      (await page.getByTestId("session").count()) >= 3 ? true : null,
    );
    await screenshot("overview-three");
    record("overview: all Sessions", `${await page.getByTestId("session").count()} Sessions listed (one archived)`);
  } finally {
    if (browser !== null) await browser.close().catch(() => {});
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
    await removeWhatWeCreated(imagesBefore);
    if (!options.keep && options.home === null) fs.rmSync(workDir, { recursive: true, force: true });
    else console.log(`kept: ${home}, ${shotsDir}`);
  }

  console.log("\nsmoke run steps:");
  for (const entry of steps) console.log(`  - ${entry.step}: ${entry.observation}`);
}

main().catch((error) => {
  console.error(`smoke run failed: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
