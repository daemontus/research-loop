/**
 * Seam 1, end to end: the Skill library with a real rootless Podman Container
 * per Agent and scripted faux turns. Offline — a local skill folder is the
 * fixture; no test reaches skills.sh or the network.
 *
 * What this file proves:
 *
 * - a local skill installed into the library is listed in every Agent's system
 *   prompt (`- name: description — /skills/name/SKILL.md`), its files are
 *   readable in the Agent's Container at `/skills/<name>/...` (read_file,
 *   list_dir, bash), and `/skills` is read-only: write_file and edit_file
 *   refuse it with a clear error, a bash write fails, and the library on the
 *   host is unchanged;
 * - the Session's `/skills` view is removed when the Session ends;
 * - `propose_skill_install` (worker) → `reviewer_skill_review` →
 *   `approve_skill_install` (reviewer) installs the skill into the Session's
 *   view before the worker's next turn: the files appear in the *running*
 *   Container and the worker is told the skill's name, description and path;
 * - `reject_skill_install` installs nothing, tells the worker why, and the
 *   skill stays unavailable;
 * - illegal moves and unusable proposals get corrections and change nothing;
 * - a crash after a runtime approval keeps the Session's `/skills` view (and
 *   the approved skill) across the restart; an aborted Session leaves no view
 *   behind; the startup sweep removes a finished Session's view.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { Skill } from "../src/schema.ts";
import {
  getJson,
  postJson,
  removeTestHome,
  sendMethod,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import { workerOverlayView } from "./helpers/sandbox.ts";
import {
  isErrorResult,
  readTrace,
  sessionOf,
  textOf,
  toolResults,
  transcriptOf,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";
import { makeSkillFolder } from "./helpers/skills.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function homeDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-skills-home-"));
}

/** A daemon starter for one fixed data directory (stopped before it is removed). */
function daemonStarter(
  home: string,
  env: Record<string, string>,
  t: { after: (fn: () => Promise<void> | void) => void },
): () => Promise<DaemonHandle> {
  let current: DaemonHandle | null = null;
  t.after(async () => {
    await current?.stop();
    removeTestHome(home);
  });
  return async () => {
    current = await startDaemonProcess({ home, env });
    return current;
  };
}

async function installLocal(daemon: DaemonHandle, folder: string): Promise<Skill> {
  const response = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "local", path: folder },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as Skill;
}

async function launch(daemon: DaemonHandle, skills: string[], autoApproveFinal = true): Promise<string> {
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Use the Session's skills and report what you find.",
    model: "faux/m1",
    autoApproveFinal,
    skills,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  return sessionOf(launched.body).id;
}

test("a local skill is listed in the system prompt and readable read-only in the Container, offline", async (t) => {
  const dir = tempDir(t, "pat-a-mat-skills-e2e-");
  const fixtures = tempDir(t, "pat-a-mat-skills-fixtures-");
  const folder = makeSkillFolder(fixtures, {
    name: "demo-skill",
    description: "The demo skill: how to demo.",
    files: { "helper.txt": "helper-42\n", "docs/guide.md": "A guide for demos.\n" },
  });
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          toolCalls: [
            { name: "read_file", arguments: { path: "/skills/demo-skill/SKILL.md" } },
            { name: "read_file", arguments: { path: "/skills/demo-skill/helper.txt" } },
            { name: "list_dir", arguments: { path: "/skills" } },
            { name: "list_dir", arguments: { path: "/skills/demo-skill" } },
            { name: "grep", arguments: { pattern: "helper-42", path: "/skills/demo-skill" } },
            { name: "bash", arguments: { command: "cat /skills/demo-skill/helper.txt && pwd" } },
            { name: "read_file", arguments: { path: "/skills/not-there/SKILL.md" } },
            // /skills is read-only: both mutating tools refuse it, and so does bash.
            { name: "write_file", arguments: { path: "/skills/demo-skill/new.txt", content: "nope\n" } },
            {
              name: "edit_file",
              arguments: { path: "/skills/demo-skill/SKILL.md", oldString: "demo-skill", newString: "hacked" },
            },
            { name: "bash", arguments: { command: "echo nope > /skills/demo-skill/SKILL.md" } },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "read the skill", report: "Read the skill files.", artifacts: [] },
            },
          ],
        },
      ],
      reviewer: [
        {
          toolCalls: [
            { name: "read_file", arguments: { path: "/skills/demo-skill/helper.txt" } },
            { name: "list_dir", arguments: { path: "/skills" } },
          ],
        },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "the skill was readable" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const skill = await installLocal(daemon, folder);
  const libraryFile = path.join(daemon.home, "skills", "demo-skill", "SKILL.md");
  const libraryBefore = fs.readFileSync(libraryFile);
  const sessionId = await launch(daemon, ["demo-skill"]);

  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.deepEqual(
    finished.skills,
    [{ name: "demo-skill", contentHash: skill.contentHash }],
    "the Session records the skill and the hash of its copy",
  );

  const listing = "- demo-skill: The demo skill: how to demo. — /skills/demo-skill/SKILL.md";
  const worker = await transcriptOf(daemon, sessionId, "worker");
  const workerSystem = textOf(worker[0] ?? ({} as never));
  assert.equal(worker[0]?.source, "system-prompt");
  assert.match(workerSystem, /## Skills\n\nThese skills are installed for this Session, read-only, at \/skills/);
  assert.ok(workerSystem.includes(listing), "the worker's system prompt lists the skill with its path");
  const reviewer = await transcriptOf(daemon, sessionId, "reviewer");
  assert.ok(textOf(reviewer[0] ?? ({} as never)).includes(listing), "the reviewer's system prompt lists it too");

  // The files were readable in the worker's Container.
  const reads = toolResults(worker, "read_file").map((entry) => ({ text: textOf(entry), error: isErrorResult(entry) }));
  assert.ok(
    reads.some((read) => !read.error && read.text.includes("name: demo-skill")),
    "read_file read /skills/demo-skill/SKILL.md",
  );
  assert.ok(
    reads.some((read) => !read.error && read.text.includes("1\thelper-42")),
    "read_file read /skills/demo-skill/helper.txt",
  );
  const missing = reads.find((read) => read.error);
  assert.ok(missing !== undefined && /no such file: \/skills\/not-there\/SKILL\.md/.test(missing.text), "an absent skill is not there");
  const listings = toolResults(worker, "list_dir").map((entry) => textOf(entry));
  assert.ok(listings.includes("demo-skill/"), "list_dir /skills shows the skill");
  assert.ok(listings.includes("SKILL.md\ndocs/\nhelper.txt"), "list_dir /skills/demo-skill shows its files");
  const grepResult = toolResults(worker, "grep")[0];
  assert.ok(grepResult !== undefined && !isErrorResult(grepResult));
  assert.match(textOf(grepResult), /helper-42/, "grep could search the skill's files");
  const bashResults = toolResults(worker, "bash").map((entry) => ({ text: textOf(entry), error: isErrorResult(entry) }));
  assert.ok(
    bashResults.some((result) => !result.error && result.text.includes("helper-42") && result.text.includes("/sandbox")),
    "bash could read the skill's files",
  );
  // Read-only: the mutating tools refuse /skills with a clear error...
  const writeAttempt = toolResults(worker, "write_file")[0];
  assert.ok(writeAttempt !== undefined && isErrorResult(writeAttempt));
  assert.match(textOf(writeAttempt), /read-only skill view/);
  const editAttempt = toolResults(worker, "edit_file")[0];
  assert.ok(editAttempt !== undefined && isErrorResult(editAttempt));
  assert.match(textOf(editAttempt), /read-only skill view/);
  // ... and a bash write fails on the read-only mount (bash itself reports a
  // failed command as an ordinary result, not an error result).
  const bashWrite = bashResults[1];
  assert.ok(bashWrite !== undefined);
  assert.match(bashWrite.text, /command failed/);
  assert.ok(bashWrite.text.includes("Read-only file system"), bashWrite.text);
  assert.equal(bashWrite.error, false);
  // The host library is unchanged and holds no new file.
  assert.deepEqual(fs.readFileSync(libraryFile), libraryBefore);
  assert.equal(fs.existsSync(path.join(daemon.home, "skills", "demo-skill", "new.txt")), false);
  assert.equal(fs.existsSync(path.join(daemon.home, "skills", "demo-skill", "hacked")), false);

  // The reviewer read the skill too, and the Session's /skills view is gone
  // once the Session is over.
  const reviewerReads = toolResults(reviewer, "read_file").map((entry) => textOf(entry));
  assert.ok(reviewerReads.some((text) => text.includes("1\thelper-42")));
  assert.ok(toolResults(reviewer, "list_dir").map((entry) => textOf(entry)).includes("demo-skill/"));
  assert.equal(fs.existsSync(path.join(daemon.home, "sessions", sessionId, "skills")), false);
  assert.equal(fs.existsSync(path.join(daemon.home, "skills", "demo-skill", "SKILL.md")), true, "the library copy stays");
});

test("a runtime skill proposal is approved, installed into the running Session's /skills and available on the next turn", async (t) => {
  const dir = tempDir(t, "pat-a-mat-skills-approve-");
  const fixtures = tempDir(t, "pat-a-mat-skills-fixtures-");
  makeSkillFolder(fixtures, { name: "alpha" });
  const betaFolder = makeSkillFolder(fixtures, {
    name: "beta",
    description: "The beta skill: reference material for beta.",
    files: { "reference.md": "Reference for beta.\n" },
  });
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // Turn 1: a tool call in the Container before any proposal, so the
        // Container is already running when the skill is installed later.
        { toolCalls: [{ name: "bash", arguments: { command: "ls -1 /skills; test -d /skills/beta || echo no-beta-yet" } }] },
        // Turn 2 (after a nudge): propose the skill, as the only call.
        {
          toolCalls: [
            {
              name: "propose_skill_install",
              arguments: { name: "beta", reason: "I need the beta reference material." },
            },
          ],
        },
        // Turn 3 (after approval): read the approved skill in the same Container.
        {
          toolCalls: [
            { name: "read_file", arguments: { path: "/skills/beta/SKILL.md" } },
            { name: "read_file", arguments: { path: "/skills/beta/reference.md" } },
            { name: "bash", arguments: { command: "ls -1 /skills" } },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "used beta", report: "Read the approved beta skill.", artifacts: [] },
            },
          ],
        },
      ],
      reviewer: [
        {
          delayMs: 1500,
          toolCalls: [{ name: "approve_skill_install", arguments: { note: "Beta is useful for this task." } }],
        },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const alpha = await installLocal(daemon, makeSkillFolder(path.join(fixtures, "alpha-copy"), { name: "alpha" }));
  const beta = await installLocal(daemon, betaFolder);
  const sessionId = await launch(daemon, ["alpha"]);

  // The Session passes through the skill-review status while the reviewer decides.
  await waitForStatus(daemon, sessionId, ["reviewer_skill_review", "failed", "completed"], 60_000);
  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"], 120_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.deepEqual(
    finished.skills.map((entry) => entry.name).sort(),
    ["alpha", "beta"],
    "the Session recorded the approved skill",
  );
  assert.equal(finished.skills.find((entry) => entry.name === "alpha")?.contentHash, alpha.contentHash);
  assert.equal(finished.skills.find((entry) => entry.name === "beta")?.contentHash, beta.contentHash);

  // The reviewer saw the proposal and decided it.
  const reviewer = await transcriptOf(daemon, sessionId, "reviewer");
  const reviewerFactory = reviewer.filter((entry) => entry.role === "user");
  assert.deepEqual(
    reviewerFactory.map((entry) => entry.purpose),
    ["skill-review", "review"],
    "a skill-review phase, then the result review",
  );
  const proposalMessage = textOf(reviewerFactory[0] ?? ({} as never));
  assert.match(proposalMessage, /## A skill proposal \(round 1\)/);
  assert.match(proposalMessage, /- Skill: beta/);
  assert.match(proposalMessage, /- Why: I need the beta reference material\./);
  assert.match(proposalMessage, /- In the Skill library: yes — The beta skill: reference material for beta\./);
  assert.match(proposalMessage, /- Already in this Session: no/);
  assert.match(proposalMessage, /approve_skill_install/);
  assert.match(proposalMessage, /reject_skill_install/);

  // The worker was told on its next turn, and the files were readable in the
  // same Container it had been using before the approval.
  const worker = await transcriptOf(daemon, sessionId, "worker");
  const workerFactory = worker.filter((entry) => entry.role === "user");
  assert.deepEqual(
    workerFactory.map((entry) => entry.purpose),
    ["task", "skill-approved"],
    "the task, then the approval notice",
  );
  const approvedMessage = textOf(workerFactory[1] ?? ({} as never));
  assert.match(approvedMessage, /reviewer approved installing the skill beta/);
  assert.ok(
    approvedMessage.includes("- beta: The beta skill: reference material for beta. — /skills/beta/SKILL.md"),
    approvedMessage,
  );
  assert.match(approvedMessage, /read-only/);
  const bashResults = toolResults(worker, "bash").map((entry) => textOf(entry));
  assert.equal(bashResults[0]?.trim(), "alpha\nno-beta-yet", "before approval the Session only had alpha");
  assert.equal(bashResults[1]?.trim(), "alpha\nbeta", "after approval the running Container sees beta too");
  const reads = toolResults(worker, "read_file").map((entry) => textOf(entry));
  assert.ok(reads.some((text) => text.includes("name: beta")), "the approved SKILL.md was readable");
  assert.ok(reads.some((text) => text.includes("Reference for beta.")), "its supporting files were readable");

  // The per-Session view is removed when the Session ends; the library copy stays.
  assert.equal(fs.existsSync(path.join(daemon.home, "sessions", sessionId, "skills")), false);
  assert.equal(fs.existsSync(path.join(daemon.home, "skills", "beta", "reference.md")), true);
});

test("a rejected skill proposal installs nothing, tells the worker, and the skill stays unavailable", async (t) => {
  const dir = tempDir(t, "pat-a-mat-skills-reject-");
  const fixtures = tempDir(t, "pat-a-mat-skills-fixtures-");
  const alphaFolder = makeSkillFolder(fixtures, { name: "alpha" });
  const betaFolder = makeSkillFolder(fixtures, { name: "beta" });
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          toolCalls: [
            {
              name: "propose_skill_install",
              arguments: { name: "beta", reason: "I think beta would help." },
            },
          ],
        },
        {
          toolCalls: [
            { name: "read_file", arguments: { path: "/skills/beta/SKILL.md" } },
            { name: "bash", arguments: { command: "ls -1 /skills" } },
          ],
        },
        {
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "carried on", report: "Beta stayed unavailable.", artifacts: [] },
            },
          ],
        },
      ],
      reviewer: [
        {
          delayMs: 400,
          toolCalls: [
            { name: "reject_skill_install", arguments: { reason: "This Session does not need beta." } },
          ],
        },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const alpha = await installLocal(daemon, alphaFolder);
  const beta = await installLocal(daemon, betaFolder);
  const sessionId = await launch(daemon, ["alpha"]);

  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"], 120_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.deepEqual(finished.skills, [{ name: "alpha", contentHash: alpha.contentHash }], "only alpha was installed");
  assert.equal(
    finished.skills.some((entry) => entry.name === "beta" && entry.contentHash === beta.contentHash),
    false,
  );

  const worker = await transcriptOf(daemon, sessionId, "worker");
  const workerFactory = worker.filter((entry) => entry.role === "user");
  assert.deepEqual(
    workerFactory.map((entry) => entry.purpose),
    ["task", "skill-rejected"],
    "the rejection moved the worker on",
  );
  const rejected = textOf(workerFactory[1] ?? ({} as never));
  assert.match(rejected, /rejected your proposal to install the skill beta: This Session does not need beta\./);
  assert.match(rejected, /Nothing was installed; the skill is not available/);
  // The skill stays unavailable: the file is not there and /skills lists only alpha.
  const readAttempt = toolResults(worker, "read_file")[0];
  assert.ok(readAttempt !== undefined && isErrorResult(readAttempt));
  assert.match(textOf(readAttempt), /no such file: \/skills\/beta\/SKILL\.md/);
  assert.equal(toolResults(worker, "bash")[0] !== undefined && textOf(toolResults(worker, "bash")[0] as never).trim(), "alpha");
  // Its system prompt never listed beta.
  assert.equal(textOf(worker[0] ?? ({} as never)).includes("beta"), false);

  const reviewer = await transcriptOf(daemon, sessionId, "reviewer");
  assert.equal(textOf(reviewer[0] ?? ({} as never)).includes("beta"), false);
  assert.deepEqual(
    reviewer.filter((entry) => entry.role === "user").map((entry) => entry.purpose),
    ["skill-review", "review"],
  );
  assert.match(textOf(toolResults(reviewer, "reject_skill_install")[0] ?? ({} as never)), /rejected/i);
  assert.equal(fs.existsSync(path.join(daemon.home, "sessions", sessionId, "skills")), false);
  // The library still has beta for other Sessions.
  assert.equal(fs.existsSync(path.join(daemon.home, "skills", "beta", "SKILL.md")), true);
});

test("illegal and unusable skill control-tool calls get corrections and change nothing", async (t) => {
  const dir = tempDir(t, "pat-a-mat-skills-illegal-");
  const fixtures = tempDir(t, "pat-a-mat-skills-fixtures-");
  const alphaFolder = makeSkillFolder(fixtures, { name: "alpha" });
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // Wrong Role: approve_skill_install belongs to the reviewer.
        { toolCalls: [{ name: "approve_skill_install", arguments: { note: "let me in" } }] },
        // Unusable proposal: no such skill in the library and no source.
        {
          toolCalls: [
            { name: "propose_skill_install", arguments: { name: "ghost-skill", reason: "I want it" } },
          ],
        },
        // Unusable proposal: a malformed name.
        {
          toolCalls: [
            { name: "propose_skill_install", arguments: { name: "../evil", reason: "I want it" } },
          ],
        },
        // Unusable proposal: the Session already has alpha.
        {
          toolCalls: [
            { name: "propose_skill_install", arguments: { name: "alpha", reason: "again" } },
          ],
        },
        // Legal: submit the result.
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "done", report: "All attempts were refused.", artifacts: [] } },
          ],
        },
      ],
      reviewer: [
        // Wrong Role for the reviewer: proposing belongs to the worker.
        {
          toolCalls: [{ name: "propose_skill_install", arguments: { name: "alpha", reason: "not mine to propose" } }],
        },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const alpha = await installLocal(daemon, alphaFolder);
  const sessionId = await launch(daemon, ["alpha"]);

  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"], 120_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.deepEqual(finished.skills, [{ name: "alpha", contentHash: alpha.contentHash }], "nothing was installed");

  const worker = await transcriptOf(daemon, sessionId, "worker");
  // Every illegal call is an error tool result whose text starts with "Correction:".
  const approveAttempt = toolResults(worker, "approve_skill_install")[0];
  assert.ok(approveAttempt !== undefined && isErrorResult(approveAttempt));
  assert.match(textOf(approveAttempt), /^Correction: /);
  assert.match(textOf(approveAttempt), /belongs to the reviewer Role/);
  const proposals = toolResults(worker, "propose_skill_install");
  assert.equal(proposals.length, 3, "three proposals were refused, none handed over");
  for (const proposal of proposals) assert.equal(isErrorResult(proposal), true, textOf(proposal));
  assert.match(textOf(proposals[0] as never), /^Correction: /);
  assert.match(textOf(proposals[0] as never), /Nothing changed/);
  assert.match(textOf(proposals[0] as never), /there is no skill named ghost-skill in the Skill library/);
  assert.match(textOf(proposals[0] as never), /skills\.sh source in `from`/);
  // A malformed name never reaches the Workflow: the tool's own schema refuses it first.
  assert.match(textOf(proposals[1] as never), /Validation failed for tool "propose_skill_install"/);
  assert.match(textOf(proposals[1] as never), /expected to match/);
  assert.match(textOf(proposals[2] as never), /^Correction: /);
  assert.match(textOf(proposals[2] as never), /already has the skill alpha/);
  // No skill review phase ever ran: the worker submitted from its first phase.
  const reviewer = await transcriptOf(daemon, sessionId, "reviewer");
  assert.deepEqual(
    reviewer.filter((entry) => entry.role === "user").map((entry) => entry.purpose),
    ["review"],
    "no skill-review phase happened",
  );
  const reviewerProposal = toolResults(reviewer, "propose_skill_install")[0];
  assert.ok(reviewerProposal !== undefined && isErrorResult(reviewerProposal));
  assert.match(textOf(reviewerProposal), /^Correction: /);
  assert.match(textOf(reviewerProposal), /belongs to the worker Role/);
  // All failed attempts stayed inside the first phase: one task message, no skill messages.
  assert.deepEqual(
    worker.filter((entry) => entry.role === "user").map((entry) => entry.purpose),
    ["task"],
  );
  assert.equal(fs.existsSync(path.join(daemon.home, "skills", "ghost-skill")), false);
  assert.equal(fs.existsSync(path.join(daemon.home, "skills", "../evil")), false);
});

test("a crash after a runtime approval keeps the Session's skills view, and an abort leaves no view", async (t) => {
  const dir = tempDir(t, "pat-a-mat-skills-recovery-");
  const fixtures = tempDir(t, "pat-a-mat-skills-fixtures-");
  const alphaFolder = makeSkillFolder(fixtures, { name: "alpha" });
  const betaFolder = makeSkillFolder(fixtures, { name: "beta" });
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        worker: [
          {
            toolCalls: [
              { name: "propose_skill_install", arguments: { name: "beta", reason: "Need beta after all." } },
            ],
          },
          // The turn in flight when the daemon is killed: a slow bash call.
          { toolCalls: [{ name: "bash", arguments: { command: "sleep 20" } }] },
          // After the restart: the approved skill must be readable.
          {
            toolCalls: [
              { name: "read_file", arguments: { path: "/skills/beta/SKILL.md" } },
              { name: "read_file", arguments: { path: "/skills/beta/reference.md" } },
              { name: "bash", arguments: { command: "ls -1 /skills" } },
            ],
          },
          {
            toolCalls: [
              { name: "submit_result", arguments: { summary: "used beta", report: "Read beta after a crash.", artifacts: [] } },
            ],
          },
        ],
        reviewer: [
          { toolCalls: [{ name: "approve_skill_install", arguments: {} }] },
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }] },
        ],
      },
    }),
  );
  const home = homeDir();
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace };
  const start = daemonStarter(home, env, t);
  let daemon = await start();

  const alpha = await installLocal(daemon, alphaFolder);
  const beta = await installLocal(daemon, betaFolder);
  const sessionId = await launch(daemon, ["alpha"]);

  // Wait until the worker has been told about the approved skill and its slow
  // bash call is in flight (two model requests: the proposal and the bash).
  await waitFor(
    "the worker's bash turn after the approval",
    async () => {
      const entries = await transcriptOf(daemon, sessionId, "worker");
      const sent = entries.some(
        (entry) => entry.role === "user" && entry.purpose === "skill-approved",
      );
      return sent && readTrace(trace).length >= 3 ? true : null;
    },
    { timeoutMs: 90_000, intervalMs: 200 },
  );
  const sessionDir = path.join(home, "sessions", sessionId);
  const betaView = path.join(sessionDir, "skills", "beta", "SKILL.md");
  await waitFor("the Session's /skills view to hold both skills", async () =>
    fs.existsSync(betaView) && fs.existsSync(path.join(sessionDir, "skills", "alpha", "SKILL.md")) ? true : null,
  );

  // Crash the Factory while the bash call is in flight, then leave a finished
  // Session's orphan /skills directory in the data directory.
  await daemon.crash();
  const orphan = path.join(home, "sessions", "ses_orphan000000", "skills", "ghost", "SKILL.md");
  fs.mkdirSync(path.dirname(orphan), { recursive: true });
  fs.writeFileSync(orphan, "---\nname: ghost\ndescription: Orphan.\n---\n");

  daemon = await start();
  const swept = await waitFor("the startup sweep to remove the orphan /skills view", async () =>
    fs.existsSync(path.join(home, "sessions", "ses_orphan000000", "skills")) ? null : true,
  );
  assert.equal(swept, true);

  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"], 120_000);
  assert.equal(finished.status, "completed", `the Session failed after recovery: ${finished.error ?? ""}`);
  assert.deepEqual(
    finished.skills.map((entry) => entry.name).sort(),
    ["alpha", "beta"],
    "the Session's recorded skills survived the restart",
  );
  assert.equal(finished.skills.find((entry) => entry.name === "beta")?.contentHash, beta.contentHash);
  assert.equal(finished.skills.find((entry) => entry.name === "alpha")?.contentHash, alpha.contentHash);

  const worker = await transcriptOf(daemon, sessionId, "worker");
  const factoryMessages = worker.filter((entry) => entry.role === "user");
  assert.deepEqual(
    factoryMessages.map((entry) => entry.purpose),
    ["task", "skill-approved"],
    "the approval notice was not sent twice after the restart",
  );
  assert.match(textOf(factoryMessages[1] ?? ({} as never)), /approved installing the skill beta/);
  // The interrupted bash call was reported as interrupted, once.
  const interrupted = toolResults(worker, "bash").filter((entry) => /^Interrupted:/.test(textOf(entry)));
  assert.equal(interrupted.length, 1);
  // After the restart the approved skill's files were readable, and /skills listed both.
  const reads = toolResults(worker, "read_file").map((entry) => ({ text: textOf(entry), error: isErrorResult(entry) }));
  assert.ok(reads.some((read) => !read.error && read.text.includes("name: beta")), "beta was still readable after the restart");
  assert.ok(reads.some((read) => !read.error && read.text.includes("Reference for beta.")));
  const listings = toolResults(worker, "bash").map((entry) => textOf(entry).trim());
  assert.ok(listings.includes("alpha\nbeta"), "the recovered Session's /skills held both skills");
  assert.equal(fs.existsSync(path.join(sessionDir, "skills")), false, "the completed Session's view was removed");

  // A Session that is aborted leaves no /skills view and no Container behind.
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        worker: [{ toolCalls: [{ name: "bash", arguments: { command: "touch /sandbox/at-sleep; sleep 47" } }] }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "unused" } }] }],
      },
    }),
  );
  const abortedId = await launch(daemon, ["alpha"]);
  const atSleep = path.join(workerOverlayView(home, abortedId), "at-sleep");
  await waitFor(
    "the aborted Session's worker to be inside its bash call",
    async () => {
      try {
        return fs.statSync(atSleep).isFile() ? true : null;
      } catch {
        return null;
      }
    },
    { timeoutMs: 60_000, intervalMs: 50 },
  );
  assert.equal(
    fs.existsSync(path.join(home, "sessions", abortedId, "skills", "alpha", "SKILL.md")),
    true,
    "the aborted Session has its /skills view while it runs",
  );
  const aborted = await postJson(`${daemon.url}/api/sessions/${abortedId}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  assert.equal(sessionOf(aborted.body).status, "aborted");
  assert.equal(fs.existsSync(path.join(home, "sessions", abortedId, "skills")), false, "an aborted Session leaves no /skills view");
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${abortedId}`), [], "the aborted Session's Containers are gone");
  // The library copies are untouched by all of this.
  assert.equal(fs.existsSync(path.join(home, "skills", "alpha", "SKILL.md")), true);
  assert.equal(fs.existsSync(path.join(home, "skills", "beta", "SKILL.md")), true);
  // Wrong methods on the library are 405s.
  assert.equal((await sendMethod(`${daemon.url}/api/skills/alpha`, daemon.token, "PATCH")).status, 405);
});
