/**
 * Seam 1 with the CLI in front: the `pat-a-mat` command as the Operator runs
 * it, against a real daemon (temp data directory, faux script, real rootless
 * Podman Containers).
 *
 * - a one-shot faux Session is driven **entirely through the CLI**: launch
 *   with a prompt file, ls, pause, message (pending while paused), resume,
 *   message (waking the Agent at awaiting_final_approval), export, abort;
 * - `launch` takes all four Sandbox sources, skills, Secret grants,
 *   recipients, an Environment and `--json`;
 * - the exit codes: 0 success, 1 an API or other error (404, 401, a missing
 *   token, an unreachable Factory), 2 a wrong command line (including an
 *   ambiguous Session id prefix);
 * - the API token never appears in an argument, on stdout or on stderr.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { extractTarFile, writeTarFile } from "../src/sandbox/tar.ts";
import type {
  HumanMessage,
  HumanMessageListResponse,
  Session,
  SessionListResponse,
} from "../src/schema.ts";
import { CliRunner, runCli, type CliResult } from "./helpers/cli.ts";
import {
  getJson,
  postJson,
  putJson,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { makeCleanRepo } from "./helpers/gitfixtures.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import { settle, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";
import { makeSkillFolder } from "./helpers/skills.ts";

/** A URL on the loopback address that nothing is listening on. */
async function closedPortUrl(): Promise<string> {
  return await new Promise<string>((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(`http://127.0.0.1:${port}`));
    });
  });
}

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Parse `launched|paused|resumed|aborted <id>: status=<status> paused=<yes|no>`. */
function stateLine(result: CliResult): { verb: string; id: string; status: string; paused: boolean } {
  const match = /^(\w+) (\S+): status=(\S+) paused=(yes|no)$/m.exec(result.stdout);
  assert.ok(match !== null, `a state line on stdout: ${JSON.stringify(result.stdout)}`);
  return { verb: match[1] as string, id: match[2] as string, status: match[3] as string, paused: match[4] === "yes" };
}

/** Parse `ls --json`: one JSON document on stdout, and nothing else. */
function sessionsOf(result: CliResult): Session[] {
  const parsed = JSON.parse(result.stdout) as SessionListResponse;
  return parsed.sessions;
}

/** The `ls` row of one Session. */
function rowOf(result: CliResult, sessionId: string): string {
  const row = result.stdout.split("\n").find((line) => line.startsWith(sessionId));
  assert.ok(row !== undefined, `a row for ${sessionId} in:\n${result.stdout}`);
  return row;
}

/** SHA-256 of a file, as hex. */
function sha256OfFile(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** The Agent Slot's transcript entries that are the Operator's messages. */
async function humanEntriesOf(daemon: DaemonHandle, sessionId: string, slot: string): Promise<string[]> {
  const entries = await transcriptOf(daemon, sessionId, slot);
  return entries
    .filter((entry) => entry.source === "operator" && entry.purpose === "human")
    .map((entry) => entry.humanMessageId ?? "");
}

test("a faux Session is driven entirely through the CLI: launch, ls, pause, message, resume, export, abort", async (t) => {
  const dir = tempDir(t, "pat-a-mat-cli-e2e-");
  const promptFile = path.join(dir, "prompt.txt");
  fs.writeFileSync(promptFile, "Write notes.txt with a greeting.\n");

  const script = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // 1: a slow turn, so the test can pause while a request is in flight
        // (5 s is generous: the pause has to land before this turn ends)
        {
          delayMs: 5000,
          text: "Writing notes.txt.",
          toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "hello from the CLI\n" } }],
        },
        // 2: submitted once the Session is resumed
        {
          text: "Submitting.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "wrote notes.txt",
                report: "Wrote notes.txt in /sandbox.",
                artifacts: ["notes.txt"],
              },
            },
          ],
        },
        // 3 and 4: the two human-message turns (text only: no Container needed)
        { text: "Noted: the Operator asked for more.txt." },
        { text: "Noted: the Operator's second message." },
      ],
      reviewer: [
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "notes.txt is right", verification: [] } }] },
      ],
    },
  });
  const trace = path.join(dir, "faux-trace.jsonl");
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: script, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());
  const cli = new CliRunner(daemon, dir);

  // ---- launch, with the prompt in a file --------------------------------
  const launched = await cli.run(["launch", "--prompt-file", promptFile, "--model", "faux/m1"]);
  assert.equal(launched.code, 0, launched.stderr);
  assert.equal(launched.stderr, "", "a launch that works says nothing on stderr");
  const opened = stateLine(launched);
  assert.equal(opened.verb, "launched");
  assert.match(opened.id, /^ses_[0-9a-f]{12}$/);
  assert.equal(opened.status, "worker_working");
  assert.equal(opened.paused, false);
  const sessionId = opened.id;

  // ---- ls: the human table and one JSON document ------------------------
  const listed = await cli.run(["ls"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout.split("\n")[0] as string, /^ID\s+STATUS\s+PAUSED\s+MODEL\s+COST\s+TOKENS\s+PROMPT$/);
  assert.match(rowOf(listed, sessionId), /worker_working\s+no\s+faux\/m1\s+\S+\s+\d+\s+Write notes\.txt with a greeting\./);

  const listedJson = await cli.run(["ls", "--json"]);
  assert.equal(listedJson.code, 0, listedJson.stderr);
  const [listedSession] = sessionsOf(listedJson);
  assert.equal(listedSession?.id, sessionId);
  assert.equal(listedSession?.prompt, "Write notes.txt with a greeting.\n", "the prompt file's text is the prompt");
  assert.equal(listedSession?.status, "worker_working");
  assert.equal(listedSession?.paused, false);
  assert.deepEqual(listedSession?.agents.map((agent) => agent.slot), ["worker", "reviewer"]);

  // ---- pause while the worker's first model request is in flight --------
  await waitFor(
    "the worker's first model request",
    async () => {
      const text = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "";
      return text.includes('"kind":"request"') ? true : null;
    },
    { timeoutMs: 30_000, intervalMs: 100 },
  );
  const paused = await cli.run(["pause", sessionId]);
  assert.equal(paused.code, 0, paused.stderr);
  assert.deepEqual(stateLine(paused), { verb: "paused", id: sessionId, status: "worker_working", paused: true });

  // The in-flight turn finishes and its tool runs; the next request is held.
  await waitFor(
    "the worker's in-flight turn to finish",
    async () => {
      const entries = await transcriptOf(daemon, sessionId, "worker");
      return entries.some((entry) => entry.role === "toolResult") ? entries : null;
    },
    { timeoutMs: 60_000 },
  );
  await settle(1500);
  const whilePaused = await cli.run(["ls", "--json"]);
  assert.equal(sessionsOf(whilePaused)[0]?.paused, true);
  assert.equal(sessionsOf(whilePaused)[0]?.status, "worker_working", "a paused Session makes no progress");
  assert.match(rowOf(await cli.run(["ls"]), sessionId), /worker_working\s+yes\s+faux\/m1/);
  const requestsWhilePaused = fs
    .readFileSync(trace, "utf8")
    .split("\n")
    .filter((line) => line.includes('"kind":"request"')).length;
  assert.equal(requestsWhilePaused, 1, "no new model request reached the Provider while paused");
  assert.deepEqual(
    (await transcriptOf(daemon, sessionId, "worker")).filter((entry) => entry.role === "toolResult").length,
    1,
    "the worker ran no tool while the next request was held",
  );

  // ---- message while paused: stored, and pending -------------------------
  const pendingMessage = await cli.run([
    "message",
    sessionId,
    "worker",
    "Please also add more.txt",
    "--json",
  ]);
  assert.equal(pendingMessage.code, 0, pendingMessage.stderr);
  const first: HumanMessage = JSON.parse(pendingMessage.stdout);
  assert.match(first.id, /^hmsg_[0-9a-f]{12}$/);
  assert.equal(first.sessionId, sessionId);
  assert.equal(first.slot, "worker");
  assert.equal(first.text, "Please also add more.txt");
  assert.equal(first.deliveredAt, null, "a paused Session delivers nothing: the message waits");

  // ---- resume: the Agent carries on and the message is delivered --------
  const resumed = await cli.run(["resume", sessionId]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.deepEqual(stateLine(resumed), { verb: "resumed", id: sessionId, status: "worker_working", paused: false });

  const awaiting = await waitForStatus(daemon, sessionId, ["awaiting_final_approval", "failed"], 90_000);
  assert.equal(awaiting.status, "awaiting_final_approval", `the Session failed: ${awaiting.error ?? ""}`);
  assert.equal(awaiting.paused, false);

  // The message that waited through the pause is in the worker's transcript.
  await waitFor(
    "the pending human message to be delivered",
    async () => (await humanEntriesOf(daemon, sessionId, "worker")).includes(first.id) ? true : null,
    { timeoutMs: 30_000 },
  );
  const messages = await getJson(`${daemon.url}/api/sessions/${sessionId}/agents/worker/messages`, daemon.token);
  assert.equal(messages.status, 200);
  const delivered = (messages.body as HumanMessageListResponse).messages[0] as HumanMessage;
  assert.equal(delivered.id, first.id);
  assert.notEqual(delivered.deliveredAt, null, "the message reached the Agent's transcript");

  // ---- message at awaiting_final_approval wakes the idle Agent ----------
  const second = await cli.run(["message", sessionId, "worker", "Anything", "else?"]);
  assert.equal(second.code, 0, second.stderr);
  const sent = /^sent (hmsg_[0-9a-f]{12}) to (\S+\/\S+): delivered=(yes|no)$/m.exec(second.stdout);
  assert.ok(sent !== null, `message output: ${JSON.stringify(second.stdout)}`);
  assert.equal(sent[2], `${sessionId}/worker`);
  const secondId = sent[1] as string;
  assert.notEqual(secondId, first.id);
  await waitFor(
    "the waking human message to be delivered",
    async () => (await humanEntriesOf(daemon, sessionId, "worker")).includes(secondId) ? true : null,
    { timeoutMs: 60_000 },
  );
  const afterWake = JSON.parse((await cli.run(["ls", "--json"])).stdout) as SessionListResponse;
  assert.equal(afterWake.sessions[0]?.status, "awaiting_final_approval", "a human turn does not change the status");
  assert.equal(afterWake.sessions[0]?.paused, false);

  // ---- export: a tar whose bytes and SHA-256 are the API's ---------------
  const exportFile = path.join(dir, "sandbox.tar");
  const exported = await cli.run(["export", sessionId, "--out", exportFile]);
  assert.equal(exported.code, 0, exported.stderr);
  const exportLine = /^exported (\S+): (\d+) bytes, sha256 ([0-9a-f]{64})$/m.exec(exported.stdout);
  assert.ok(exportLine !== null, `export output: ${JSON.stringify(exported.stdout)}`);
  assert.equal(exportLine[1], exportFile);
  const bytes = Number(exportLine[2]);
  const sha = exportLine[3] as string;
  assert.equal(fs.statSync(exportFile).size, bytes, "the CLI says how many bytes it wrote");
  assert.equal(sha256OfFile(exportFile), sha, "the CLI printed the hash of the bytes it wrote");
  // The daemon sends the same hash for the same Sandbox: the CLI's file is the export.
  const apiExport = await fetch(`${daemon.url}/api/sessions/${sessionId}/export`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  assert.equal(apiExport.headers.get("x-export-sha256"), sha, "the CLI wrote exactly the bytes the API serves");
  assert.equal(Buffer.from(await apiExport.arrayBuffer()).length, bytes);

  const unpacked = path.join(dir, "unpacked");
  extractTarFile(exportFile, unpacked);
  assert.equal(fs.readFileSync(path.join(unpacked, "notes.txt"), "utf8"), "hello from the CLI\n");

  // Export with the default name: pat-a-mat-<session id>.tar in the working directory.
  const defaultExport = await cli.run(["export", sessionId]);
  assert.equal(defaultExport.code, 0, defaultExport.stderr);
  const defaultFile = path.join(dir, `pat-a-mat-${sessionId}.tar`);
  assert.equal(defaultExport.stdout.trim(), `exported ${defaultFile}: ${bytes} bytes, sha256 ${sha}`);
  assert.equal(sha256OfFile(defaultFile), sha, "the default file is the same archive");
  fs.rmSync(defaultFile, { force: true });
  fs.rmSync(exportFile, { force: true });
  assert.equal(fs.existsSync(defaultFile), false, "the export files are removed by the test");
  assert.equal(fs.existsSync(exportFile), false, "the export files are removed by the test");

  // ---- abort: the Session ends for good ----------------------------------
  const aborted = await cli.run(["abort", sessionId]);
  assert.equal(aborted.code, 0, aborted.stderr);
  assert.deepEqual(stateLine(aborted), { verb: "aborted", id: sessionId, status: "aborted", paused: false });
  const afterAbort = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
  assert.equal(afterAbort.status, 200);
  assert.equal((afterAbort.body as Session).status, "aborted");
  assert.equal((afterAbort.body as Session).error, null, "an aborted Session did not fail");
  assert.equal((await cli.run(["ls", "--json"])).code, 0);
  assert.equal(sessionsOf(await cli.run(["ls", "--json"]))[0]?.status, "aborted");

  // Its Containers are gone, and no pausing an aborted Session: the API's refusal is exit 1.
  const containers = await containersWithLabel(`pat-a-mat.session=${sessionId}`);
  assert.equal(containers.length, 0, `no Container of ${sessionId} is left: ${containers.join(", ")}`);

  const refused = await cli.run(["pause", sessionId]);
  assert.equal(refused.code, 1, "a terminal Session cannot be paused: the API error is exit code 1");
  assert.match(refused.stderr, /^pat-a-mat: invalid_state: the Session \S+ is aborted, so it cannot be paused \(HTTP 409\)$/m);
  assert.equal(refused.stdout, "", "nothing on stdout for a failed command");

  // ---- the token never showed up anywhere --------------------------------
  assert.ok(cli.assertTokenNeverLeaked() >= 12, "every CLI run of this test kept the token out of argv and its streams");
});

test("launch takes a prompt file, all four Sandbox sources, skills, Secret grants, recipients, an Environment and --json", async (t) => {
  const dir = tempDir(t, "pat-a-mat-cli-launch-");
  const script = writeScript(dir, "faux-script.json", {
    agents: {
      // Control tools only: no Container has to start, so each Session is cheap.
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Nothing to do.", artifacts: [] } }] }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine", verification: [] } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
  t.after(() => daemon.stop());
  const cli = new CliRunner(daemon, dir);

  // A Secret, a skill and an Import root exist to be named by the launch.
  const storedSecret = await postJson(`${daemon.url}/api/secrets`, daemon.token, {
    name: "OPENALEX_KEY",
    value: "secret-value-0123456789",
  });
  assert.equal(storedSecret.status, 201, JSON.stringify(storedSecret.body));
  const skillFolder = makeSkillFolder(path.join(dir, "skills-src"), { name: "demo-skill" });
  const installedSkill = await postJson(`${daemon.url}/api/skills`, daemon.token, {
    source: { kind: "local", path: skillFolder },
  });
  assert.equal(installedSkill.status, 201, JSON.stringify(installedSkill.body));
  const root = path.join(dir, "roots");
  fs.mkdirSync(path.join(root, "project"), { recursive: true });
  fs.writeFileSync(path.join(root, "project", "seed.txt"), "hello from the host\n");
  const roots = await putJson(`${daemon.url}/api/settings`, daemon.token, { importRoots: [root] });
  assert.equal(roots.status, 200, JSON.stringify(roots.body));

  // The clonable repository and the archive to upload.
  const repo = path.join(dir, "repo");
  makeCleanRepo(repo, path.join(dir, "remote.git"));
  const archiveDir = path.join(dir, "archive-content");
  fs.mkdirSync(path.join(archiveDir, "nested"), { recursive: true });
  fs.writeFileSync(path.join(archiveDir, "nested", "archived.txt"), "from the archive\n");
  const archiveFile = path.join(dir, "content.tar");
  writeTarFile(archiveDir, archiveFile);
  assert.ok(fs.statSync(archiveFile).size > 0);

  /** Launch one Session through the CLI and wait for it to complete. */
  async function launchAndFinish(args: string[]): Promise<{ result: CliResult; session: Session }> {
    const result = await cli.run([...args, "--auto-approve"]);
    assert.equal(result.code, 0, result.stderr);
    const line = stateLine(result);
    const done = await waitForStatus(daemon, line.id, ["completed", "failed"], 60_000);
    assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}`);
    return { result, session: done };
  }

  /** Export a Session through the CLI and list the archive's tree. */
  async function exportedTree(sessionId: string): Promise<string[]> {
    const file = path.join(dir, `export-${sessionId}.tar`);
    const result = await cli.run(["export", sessionId, "--out", file]);
    assert.equal(result.code, 0, result.stderr);
    const unpacked = path.join(dir, `unpacked-${sessionId}`);
    extractTarFile(file, unpacked);
    fs.rmSync(file, { force: true });
    const names: string[] = [];
    const walk = (current: string, prefix: string): void => {
      for (const name of fs.readdirSync(current).sort()) {
        const abs = path.join(current, name);
        const rel = prefix === "" ? name : `${prefix}/${name}`;
        names.push(rel);
        if (fs.statSync(abs).isDirectory() && name !== ".git") walk(abs, rel);
      }
    };
    walk(unpacked, "");
    return names;
  }

  // ---- an empty source, the default --------------------------------------
  const empty = await launchAndFinish(["launch", "--prompt", "An empty Sandbox.", "--model", "faux/m1", "--source", "empty"]);
  assert.equal(empty.session.prompt, "An empty Sandbox.");
  assert.deepEqual(await exportedTree(empty.session.id), [], "an empty Sandbox exports no entries");

  // ---- a clone source ----------------------------------------------------
  const cloned = await launchAndFinish([
    "launch",
    "--prompt",
    "Work on the cloned repository.",
    "--model",
    "faux/m1",
    "--source",
    "clone",
    "--clone-url",
    repo,
    "--clone-branch",
    "main",
  ]);
  const cloneTree = await exportedTree(cloned.session.id);
  assert.ok(cloneTree.includes("README.md"), `the cloned repository's file is in the Sandbox: ${cloneTree.join(", ")}`);
  const cloneUnpacked = path.join(dir, `unpacked-${cloned.session.id}`);
  assert.equal(fs.readFileSync(path.join(cloneUnpacked, "README.md"), "utf8"), "clean\n");

  // The clone kind can also be left to the flag that names its URL.
  const inferred = await cli.run(["launch", "--prompt", "Clone by flag.", "--model", "faux/m1", "--clone-url", repo, "--auto-approve"]);
  assert.equal(inferred.code, 0, inferred.stderr);
  assert.equal((await waitForStatus(daemon, stateLine(inferred).id, ["completed", "failed"], 60_000)).status, "completed");

  // ---- a host-path source ------------------------------------------------
  const hostPath = await launchAndFinish([
    "launch",
    "--prompt",
    "Copy the host directory.",
    "--model",
    "faux/m1",
    "--source",
    "host-path",
    "--host-path",
    path.join(root, "project"),
  ]);
  assert.ok((await exportedTree(hostPath.session.id)).includes("seed.txt"));
  assert.equal(
    fs.readFileSync(path.join(dir, `unpacked-${hostPath.session.id}`, "seed.txt"), "utf8"),
    "hello from the host\n",
  );
  // A path outside the Import roots is the daemon's refusal: exit 1, and the code is named.
  const denied = await cli.run([
    "launch",
    "--prompt",
    "Copy outside the roots.",
    "--model",
    "faux/m1",
    "--host-path",
    dir,
  ]);
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /^pat-a-mat: import_root_denied: .*\(HTTP 400\)$/m);

  // ---- an archive source, uploaded by the CLI ----------------------------
  const archived = await launchAndFinish([
    "launch",
    "--prompt",
    "Work from the archive.",
    "--model",
    "faux/m1",
    "--source",
    "archive",
    "--archive",
    archiveFile,
  ]);
  assert.match(archived.result.stderr, /^uploaded \d+ bytes as upl_[0-9a-f]{12}$/m, "the CLI reports the upload on stderr");
  const archiveTree = await exportedTree(archived.session.id);
  assert.ok(archiveTree.includes("nested/archived.txt"), `the archive's file is in the Sandbox: ${archiveTree.join(", ")}`);
  assert.equal(fs.readFileSync(path.join(dir, `unpacked-${archived.session.id}`, "nested", "archived.txt"), "utf8"), "from the archive\n");
  const uploads = fs.readdirSync(path.join(daemon.home, "uploads"));
  assert.equal(uploads.length, 0, "the launch consumed its upload");

  // ---- --json prints one JSON document: the Session record ---------------
  const asJson = await cli.run([
    "launch",
    "--prompt",
    "Everything at once.",
    "--model",
    "faux/m1",
    "--workflow",
    "one-shot",
    "--environment",
    "default",
    "--skill",
    "demo-skill",
    "--secret",
    "OPENALEX_KEY",
    "--recipient",
    "first@example.com",
    "--recipient",
    "second@example.com",
    "--auto-approve",
    "--json",
  ]);
  assert.equal(asJson.code, 0, asJson.stderr);
  const session: Session = JSON.parse(asJson.stdout);
  assert.equal(session.prompt, "Everything at once.");
  assert.equal(session.model, "faux/m1");
  assert.equal(session.workflow, "one-shot");
  assert.equal(session.environment, "default");
  assert.equal(session.autoApproveFinal, true);
  assert.deepEqual(session.secrets, ["OPENALEX_KEY"]);
  assert.deepEqual(
    session.skills.map((skill) => skill.name),
    ["demo-skill"],
  );
  assert.deepEqual(session.recipients, ["first@example.com", "second@example.com"]);
  assert.equal(fs.existsSync(path.join(dir, `unpacked-${session.id}`)), false);
  assert.equal((await waitForStatus(daemon, session.id, ["completed", "failed"], 60_000)).status, "completed");

  // ---- refusals: the daemon's error code, exit 1, JSON on stdout ---------
  const unknownSecret = await cli.run([
    "launch",
    "--prompt",
    "x",
    "--model",
    "faux/m1",
    "--secret",
    "NO_SUCH_SECRET",
    "--json",
  ]);
  assert.equal(unknownSecret.code, 1);
  assert.equal((JSON.parse(unknownSecret.stdout) as { error: { code: string } }).error.code, "unknown_secret");
  assert.match(unknownSecret.stderr, /^pat-a-mat: unknown_secret: .*\(HTTP 400\)$/m);

  const unknownSkill = await cli.run(["launch", "--prompt", "x", "--model", "faux/m1", "--skill", "no-such-skill"]);
  assert.equal(unknownSkill.code, 1);
  assert.match(unknownSkill.stderr, /^pat-a-mat: unknown_skill: /m);

  const badRecipient = await cli.run(["launch", "--prompt", "x", "--model", "faux/m1", "--recipient", "not-an-address"]);
  assert.equal(badRecipient.code, 1);
  assert.match(badRecipient.stderr, /^pat-a-mat: invalid_recipient: /m);

  // An Environment that exists but has never been built is refused by the daemon:
  // the id reached it.
  const created = await postJson(`${daemon.url}/api/environments`, daemon.token, {
    id: "custom",
    name: "Custom",
    dockerfile: "FROM debian:stable-slim\nENV CUSTOM=1\n",
    description: "An Environment nobody has built.",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const unbuilt = await cli.run(["launch", "--prompt", "x", "--model", "faux/m1", "--environment", "custom"]);
  assert.equal(unbuilt.code, 1);
  assert.match(unbuilt.stderr, /^pat-a-mat: environment_not_built: /m);

  const unknownEnvironment = await cli.run(["launch", "--prompt", "x", "--model", "faux/m1", "--environment", "nowhere"]);
  assert.equal(unknownEnvironment.code, 1);
  assert.match(unknownEnvironment.stderr, /^pat-a-mat: unknown_environment: /m);

  // Ticket 33: `--epic` reaches the daemon, which refuses it on any Workflow but multi-task.
  const epicOnOneShot = await cli.run([
    ...["launch", "--prompt", "x", "--model", "faux/m1", "--workflow", "one-shot"],
    ...["--epic", "m3-github", "--json"],
  ]);
  assert.equal(epicOnOneShot.code, 1);
  assert.equal((JSON.parse(epicOnOneShot.stdout) as { error: { code: string } }).error.code, "invalid_request");
  assert.match(epicOnOneShot.stderr, /^pat-a-mat: invalid_request: .*`epic` runs an epic with the multi-task Workflow/m);

  // A prompt file that is not there: exit 1, and nothing was sent.
  const missingFile = await cli.run(["launch", "--prompt-file", path.join(dir, "no-such-prompt.txt"), "--model", "faux/m1"]);
  assert.equal(missingFile.code, 1);
  assert.match(missingFile.stderr, /^pat-a-mat: cannot read the prompt file /m);

  // No Session came of any refusal.
  const all = sessionsOf(await cli.run(["ls", "--json"]));
  assert.equal(all.length, 6, `only the six launched Sessions exist: ${all.map((s) => s.id).join(", ")}`);

  assert.ok(cli.assertTokenNeverLeaked() >= 15, "no CLI run of this test printed the token or passed it in argv");
});

test("the CLI exits 1 on an API error, a missing token or an unreachable Factory, and 2 on an ambiguous Session id", async (t) => {
  const dir = tempDir(t, "pat-a-mat-cli-errors-");
  const script = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Nothing to do.", artifacts: [] } }] }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine", verification: [] } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
  t.after(() => daemon.stop());
  const cli = new CliRunner(daemon, dir);

  // An unknown Session: the daemon answers 404 not_found, the CLI exits 1.
  const unknown = await cli.run(["pause", "ses_000000000000"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /^pat-a-mat: not_found: .*\(HTTP 404\)$/m);
  assert.equal(unknown.stdout, "");

  // A bad token: 401 unauthorized, and the token is not echoed anywhere.
  const badToken = "not-the-token-0123456789";
  const unauthorized = await runCli(["ls"], {
    env: { PAT_A_MAT_HOME: daemon.home, PAT_A_MAT_URL: daemon.url, PAT_A_MAT_TOKEN: badToken },
  });
  assert.equal(unauthorized.code, 1);
  assert.match(unauthorized.stderr, /^pat-a-mat: unauthorized: .*\(HTTP 401\)$/m);
  assert.equal(unauthorized.stdout.includes(badToken), false);
  assert.equal(unauthorized.stderr.includes(badToken), false);

  // No token at all: exit 1, and the message says where a token comes from.
  const emptyHome = path.join(dir, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  const noToken = await runCli(["ls"], { env: { PAT_A_MAT_HOME: emptyHome, PAT_A_MAT_URL: daemon.url } });
  assert.equal(noToken.code, 1);
  assert.match(noToken.stderr, /no API token: set PAT_A_MAT_TOKEN/);
  assert.equal(noToken.stdout, "");

  // The token from PAT_A_MAT_TOKEN works without a token file.
  const viaEnv = await runCli(["ls", "--json"], {
    env: { PAT_A_MAT_HOME: emptyHome, PAT_A_MAT_URL: daemon.url, PAT_A_MAT_TOKEN: daemon.token },
  });
  assert.equal(viaEnv.code, 0, viaEnv.stderr);
  assert.deepEqual(JSON.parse(viaEnv.stdout), { sessions: [] });
  assert.equal(viaEnv.stdout.includes(daemon.token), false);
  assert.equal(viaEnv.stderr.includes(daemon.token), false);

  // `--url` and `--home` as flags do the same as the environment.
  const viaFlags = await cli.runWithoutEnv(["ls", "--json", "--url", daemon.url, "--home", daemon.home]);
  assert.equal(viaFlags.code, 0, viaFlags.stderr);
  assert.deepEqual(JSON.parse(viaFlags.stdout), { sessions: [] });

  // An unreachable Factory: exit 1 with a message that names it.
  const closed = await closedPortUrl();
  const unreachable = await runCli(["ls"], {
    env: { PAT_A_MAT_HOME: daemon.home, PAT_A_MAT_URL: closed },
  });
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.stderr, new RegExp(`^pat-a-mat: cannot reach the Factory at ${closed.replace(/\./g, "\\.")}: `, "m"));

  // Two Sessions with a shared id prefix: an ambiguous prefix is a usage error
  // (exit 2) that names the candidates, an unambiguous one names the Session.
  const first = stateLine(await cli.run(["launch", "--prompt", "one", "--model", "faux/m1", "--auto-approve"])).id;
  const second = stateLine(await cli.run(["launch", "--prompt", "two", "--model", "faux/m1", "--auto-approve"])).id;
  assert.notEqual(first, second);
  const ambiguous = await cli.run(["pause", "ses_"]);
  assert.equal(ambiguous.code, 2);
  assert.match(ambiguous.stderr, /ambiguous Session id "ses_": it matches /);
  assert.ok(ambiguous.stderr.includes(first) && ambiguous.stderr.includes(second), ambiguous.stderr);

  // The shortest prefix that tells the two apart resolves to exactly one Session.
  let shared = 1;
  while (shared < first.length && first.slice(0, shared) === second.slice(0, shared)) shared += 1;
  const prefix = first.slice(0, shared);
  const exported = await cli.run(["export", prefix, "--out", path.join(dir, "prefixed.tar"), "--json"]);
  assert.equal(exported.code, 0, exported.stderr);
  assert.equal((JSON.parse(exported.stdout) as { sessionId: string }).sessionId, first, `the prefix ${prefix} names ${first}`);
  fs.rmSync(path.join(dir, "prefixed.tar"), { force: true });

  assert.ok(cli.assertTokenNeverLeaked() >= 5, "no CLI run of this test printed the token or passed it in argv");
});

test("ls with no Sessions says so, and a failed export writes no file", async (t) => {
  const dir = tempDir(t, "pat-a-mat-cli-empty-");
  const script = writeScript(dir, "faux-script.json", { agents: { worker: [], reviewer: [] } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
  t.after(() => daemon.stop());
  const cli = new CliRunner(daemon, dir);

  const human = await cli.run(["ls"]);
  assert.equal(human.code, 0, human.stderr);
  assert.equal(human.stdout.trim(), "no Sessions");
  assert.equal((await cli.run(["ls", "--json"])).stdout.trim(), '{"sessions":[]}', "one JSON document, and nothing else");

  const target = path.join(dir, "never-written.tar");
  const missing = await cli.run(["export", "ses_000000000000", "--out", target]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /^pat-a-mat: not_found: /m);
  assert.equal(fs.existsSync(target), false, "a failed export writes no file");

  assert.equal(cli.assertTokenNeverLeaked(), 3, "no CLI run of this test printed the token or passed it in argv");
});
