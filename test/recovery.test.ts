/**
 * Seam 1: durable conversations. The daemon is killed with SIGKILL in the
 * middle of a Session and started again on the same data directory; the
 * Session continues from its transcripts and completes, with no repeated
 * turns, no gaps in `seq` and no lost messages.
 *
 * A crash that lands in the middle of a tool call is the interesting case: the
 * call may have finished in its Container after the daemon died, so its output
 * is not trusted — the model is told the call was interrupted, once.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getJson, postJson, removeTestHome, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { containersWithLabel, waitForNoContainers } from "./helpers/podman.ts";
import {
  flattenedHas,
  fuseMountsUnder,
  readFlattenedFile,
  sandboxRoot,
  sandboxStack,
  workerOverlayView,
} from "./helpers/sandbox.ts";
import {
  isErrorResult,
  readTrace,
  sessionOf,
  settle,
  textOf,
  toolCallsOf,
  toolResults,
  transcriptOf,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";

/** A temporary directory the test owns and removes. */
function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A data directory for the daemons of one test; `daemonStarter` removes it. */
function homeDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-recovery-home-"));
}

/** Is a process matching `pattern` running (the grep-style bracket avoids matching itself)? */
function processRunning(pattern: string): boolean {
  try {
    execFileSync("pgrep", ["-f", pattern], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * A daemon starter for one data directory: every start replaces the handle the
 * test stops in its `after` hook, and the directory is removed only once that
 * daemon has stopped.
 */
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

function fileExists(file: string): boolean {
  try {
    fs.statSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Wait until a path exists. */
async function waitForFile(what: string, file: string): Promise<void> {
  await waitFor(what, async () => (fileExists(file) ? true : null), { timeoutMs: 120_000, intervalMs: 50 });
}

test("a paused Session stays paused across a crash and completes with no repeated turns", async (t) => {
  const dir = tempDir(t, "pat-a-mat-recovery-");
  const home = homeDir();
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Working: I will leave a note.",
          toolCalls: [
            { name: "write_file", arguments: { path: "notes.txt", content: "hello\n" } },
            { name: "bash", arguments: { command: "sleep 2" } },
          ],
        },
        {
          text: "Turn two after the restart.",
          toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "hello again\n" } }],
        },
        {
          text: "Submitting.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "wrote notes.txt", report: "Wrote notes.txt in /sandbox.", artifacts: ["notes.txt"] },
            },
          ],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        {
          toolCalls: [
            { name: "accept_result", arguments: { feedback: "notes.txt is right", verification: ["read notes.txt"] } },
          ],
        },
      ],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace };

  const start = daemonStarter(home, env, t);
  let daemon = await start();

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write notes.txt with a greeting.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);

  // The worker has made its first request and is inside the slow tool call.
  await waitFor("the worker's first model request", async () => (readTrace(trace).length >= 1 ? true : null));

  // Pause: the next request of the worker waits at the gate.
  const paused = await postJson(`${daemon.url}/api/sessions/${session.id}/pause`, daemon.token, {});
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.equal(sessionOf(paused.body).paused, true);
  const requestsWhilePaused = readTrace(trace).length;

  // The turn in flight finishes — its tool results are in the transcript —
  // and no new request reaches the provider. (Waiting for the results rather
  // than for a fixed time keeps this deterministic on a loaded host: the turn
  // holds a 2 s `bash` beside the write.)
  await waitFor(
    "the worker's first turn to finish",
    async () => {
      const worker = await transcriptOf(daemon, session.id, "worker");
      return toolResults(worker, "write_file").length >= 1 ? true : null;
    },
    { timeoutMs: 120_000, intervalMs: 50 },
  );
  await settle(1_000);
  assert.equal(readTrace(trace).length, requestsWhilePaused, "no new model request while paused");
  const stillPaused = sessionOf((await fetchSession(daemon, session.id)).body);
  assert.equal(stillPaused.status, "worker_working", "the Session is held in its phase");
  assert.equal(stillPaused.paused, true);

  // The daemon dies while the Session is paused.
  await daemon.crash();

  // Same data directory, a fresh process: the Session is picked up again, and
  // its pause is durable — nothing is requested before the Operator resumes.
  daemon = await start();
  const recovered = sessionOf((await fetchSession(daemon, session.id)).body);
  assert.equal(recovered.paused, true, "the pause survived the restart");
  assert.equal(recovered.status, "worker_working");
  await settle(1_500);
  assert.equal(readTrace(trace).length, requestsWhilePaused, "a Session recovered paused makes no request");

  const resumed = await postJson(`${daemon.url}/api/sessions/${session.id}/resume`, daemon.token, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(sessionOf(resumed.body).paused, false);

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.equal(finished.paused, false);
  assert.deepEqual(
    finished.agents.map((agent) => `${agent.slot}:${agent.status}`),
    ["worker:done", "reviewer:done"],
  );

  // The conversation is intact: every scripted turn once, in order, and the
  // transcript is gapless.
  const worker = await transcriptOf(daemon, session.id, "worker");
  assert.deepEqual(
    worker.filter((entry) => entry.role === "assistant").map((entry) => textOf(entry)),
    ["Working: I will leave a note.", "Turn two after the restart.", "Submitting."],
    "each scripted turn appears exactly once",
  );
  assert.deepEqual(
    worker.filter((entry) => entry.role === "user").map((entry) => entry.purpose),
    ["task"],
    "the task message was not sent twice",
  );
  assert.deepEqual(
    toolResults(worker, "write_file").map((entry) => textOf(entry)),
    ["wrote notes.txt (6 bytes)", "wrote notes.txt (12 bytes)"],
    "both writes ran, the second one after the restart",
  );
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  assert.deepEqual(
    reviewer.filter((entry) => entry.role === "assistant").map((entry) => textOf(entry)),
    ["", ""],
  );
  assert.equal(toolResults(reviewer, "read_file").length, 1);
  assert.equal(toolResults(reviewer, "accept_result").length, 1);
  // The completed Session's Sandbox is one flattened Layer holding the worker's work.
  assert.equal(readFlattenedFile(home, session.id, "notes.txt"), "hello again\n");

  // One model request per turn: nothing was asked twice.
  const lines = readTrace(trace);
  assert.equal(lines.filter((line) => line.slot === "worker").length, 3, "three worker requests for three turns");
  assert.equal(lines.filter((line) => line.slot === "reviewer").length, 2, "two reviewer requests for two turns");

  // A restart with nothing to resume is a no-op.
  const entriesBefore = worker.length;
  const requestsBefore = lines.length;
  await daemon.crash();
  daemon = await start();
  await settle(500);
  assert.equal(readTrace(trace).length, requestsBefore, "a finished Session asks the model nothing");
  const afterSecondRestart = await transcriptOf(daemon, session.id, "worker");
  assert.equal(afterSecondRestart.length, entriesBefore, "repairing a restart never appends to a finished transcript");
  assert.equal(sessionOf((await fetchSession(daemon, session.id)).body).status, "completed");
  await waitForNoContainers(`pat-a-mat.session=${session.id}`, "no Container is left");
});

test("a tool call that was in flight during a crash is reported to the model as interrupted", async (t) => {
  const dir = tempDir(t, "pat-a-mat-recovery-");
  const home = homeDir();
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Running a long command.",
          toolCalls: [{ name: "bash", arguments: { command: "touch /sandbox/at-sleep; echo started; sleep 46" } }],
        },
        {
          text: "The command was interrupted; I will submit what I have.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "the command was interrupted", report: "The long command was interrupted by a crash." },
            },
          ],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "handled the interruption", verification: [] } }] },
      ],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace };

  const start = daemonStarter(home, env, t);
  let daemon = await start();

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run a long command.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);

  // The tool call is running inside the Container: its first command landed.
  // The worker's Container sees its Overlay view at /sandbox; the file it
  // writes there lands in the Overlay's view on the host.
  await waitForFile("the tool call to start inside the Container", path.join(workerOverlayView(home, session.id), "at-sleep"));
  assert.notDeepEqual(
    await containersWithLabel(`pat-a-mat.session=${session.id}`),
    [],
    "the crash leaves the Container behind",
  );

  // Kill the daemon while the command is still sleeping.
  await daemon.crash();

  // The restart reports the interrupted call to the model and continues.
  daemon = await start();
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const worker = await transcriptOf(daemon, session.id, "worker");
  const calls = worker.filter((entry) => entry.role === "assistant").map((entry) => toolCallsOf(entry));
  const bashCall = (calls[0] ?? []).find((call) => call.name === "bash");
  assert.ok(bashCall !== undefined, "the worker called bash before the crash");
  const results = toolResults(worker, "bash");
  assert.equal(results.length, 1, "the interrupted call has exactly one result");
  const interrupted = results[0];
  assert.ok(interrupted !== undefined);
  assert.equal(isErrorResult(interrupted), true, "an interrupted call is an error result");
  assert.equal((interrupted.message as { toolCallId?: string }).toolCallId, bashCall.id);
  assert.match(textOf(interrupted), /^Interrupted: the pat-a-mat Factory stopped \(a crash or a restart\)/);
  assert.match(textOf(interrupted), /result is unknown/);

  // The interrupted result comes before the next turn of the model.
  const order = worker.map((entry) => `${entry.role}:${entry.seq}`).join(", ");
  const followUpTurn = worker.findIndex(
    (entry) => entry.role === "assistant" && /^The command was interrupted/.test(textOf(entry)),
  );
  assert.ok(followUpTurn >= 0, `the model's next turn is in the transcript: ${order}`);
  assert.ok(interruptIndex(worker) < followUpTurn, `the model answered after the interrupted result: ${order}`);
  assert.deepEqual(
    worker.filter((entry) => entry.role === "assistant").map((entry) => textOf(entry)),
    ["Running a long command.", "The command was interrupted; I will submit what I have."],
    "the scripted turns were consumed once each",
  );

  // The model was given the interrupted result: it is in the request that
  // produced the next turn.
  const workerRequests = readTrace(trace).filter((line) => line.slot === "worker");
  assert.equal(workerRequests.length, 2, "one request before the crash, one after");
  const followUp = workerRequests[1];
  assert.ok(followUp !== undefined);
  const seen = followUp.messages.find(
    (message) => message.role === "toolResult" && message.toolCallId === bashCall.id,
  );
  assert.ok(seen !== undefined, `the next request carried the tool result: ${JSON.stringify(followUp.messages)}`);
  assert.equal(seen.isError, true);
  assert.match(seen.text ?? "", /^Interrupted:/);
  assert.equal(
    followUp.messages[followUp.messages.length - 1]?.toolCallId,
    bashCall.id,
    "the interrupted result is the last thing the model saw before its next turn",
  );

  // The crash left a Container and a sleeping command behind; both are gone.
  await waitForNoContainers(`pat-a-mat.session=${session.id}`, "the Container was removed");
  assert.equal(processRunning("slee[p] 46"), false, "the interrupted command is not left running");

  // A further restart neither repeats the interrupted result nor asks again.
  const entriesBefore = worker.length;
  const requestsBefore = readTrace(trace).length;
  await daemon.crash();
  daemon = await start();
  await settle(500);
  assert.equal(readTrace(trace).length, requestsBefore);
  const afterRestart = await transcriptOf(daemon, session.id, "worker");
  assert.equal(afterRestart.length, entriesBefore, "the interrupted result is recorded once");
  assert.equal(toolResults(afterRestart, "bash").length, 1);
});

test("a Session waiting for Final approval is recovered across two restarts without a model request", async (t) => {
  const dir = tempDir(t, "pat-a-mat-recovery-");
  const home = homeDir();
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "submit_result", arguments: { summary: "nothing to do", report: "Nothing to do." } }] },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "agreed" } }] }],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace };

  const start = daemonStarter(home, env, t);
  let daemon = await start();

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Do nothing at all.",
    model: "faux/m1",
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const awaiting = await waitForStatus(daemon, session.id, ["awaiting_final_approval", "failed"]);
  assert.equal(awaiting.status, "awaiting_final_approval", `the Session failed: ${awaiting.error ?? ""}`);
  assert.equal(readTrace(trace).length, 2, "the worker and the reviewer each made one request");

  for (let restart = 1; restart <= 2; restart += 1) {
    await daemon.crash();
    daemon = await start();
    const recovered = sessionOf((await fetchSession(daemon, session.id)).body);
    assert.equal(recovered.status, "awaiting_final_approval", `restart ${restart} kept the Session waiting`);
    assert.equal(recovered.paused, false);
    await settle(800);
    assert.equal(readTrace(trace).length, 2, `restart ${restart} asked the model nothing`);
  }

  // The handoff the Session already had is not repeated: its transcripts are
  // exactly as they were.
  const worker = await transcriptOf(daemon, session.id, "worker");
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  assert.equal(toolResults(worker, "submit_result").length, 1);
  assert.equal(toolResults(reviewer, "accept_result").length, 1);

  const approved = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(sessionOf(approved.body).status, "completed");
  await waitForNoContainers(`pat-a-mat.session=${session.id}`);
});

test("a half-written transcript line left by a crash is dropped and the Session completes", async (t) => {
  const dir = tempDir(t, "pat-a-mat-recovery-");
  const home = homeDir();
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "first turn", toolCalls: [{ name: "bash", arguments: { command: "sleep 2" } }] },
        {
          text: "second turn",
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] }],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace };

  const start = daemonStarter(home, env, t);
  let daemon = await start();

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Do two turns.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);

  await waitFor("the worker's first model request", async () => (readTrace(trace).length >= 1 ? true : null));
  const paused = await postJson(`${daemon.url}/api/sessions/${session.id}/pause`, daemon.token, {});
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  const requestsWhilePaused = readTrace(trace).length;
  await settle(2_500);
  assert.equal(readTrace(trace).length, requestsWhilePaused, "the Session is parked at the pause gate");
  await daemon.crash();

  // A crash in the middle of an append leaves a half-written last line.
  const workerFile = path.join(home, "sessions", session.id, "agents", "worker", "transcript.jsonl");
  const reviewerFile = path.join(home, "sessions", session.id, "agents", "reviewer", "transcript.jsonl");
  const half = '{"seq":99,"id":"half-written","at":"2026-01-01T00:00:00.000Z","sessionId":"ses_';
  fs.appendFileSync(workerFile, half);
  fs.appendFileSync(reviewerFile, half);

  daemon = await start();
  await settle(1_000);
  assert.equal(readTrace(trace).length, requestsWhilePaused, "the paused Session still makes no request");
  assert.ok(!fs.readFileSync(workerFile, "utf8").includes("half-written"), "the half line was cut off the worker transcript");
  assert.ok(!fs.readFileSync(reviewerFile, "utf8").includes("half-written"), "and off the reviewer transcript");

  const resumed = await postJson(`${daemon.url}/api/sessions/${session.id}/resume`, daemon.token, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const worker = await transcriptOf(daemon, session.id, "worker");
  assert.deepEqual(
    worker.filter((entry) => entry.role === "assistant").map((entry) => textOf(entry)),
    ["first turn", "second turn"],
    "no turn was repeated and none was lost",
  );
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  assert.equal(toolResults(reviewer, "accept_result").length, 1);

  // Reading a transcript with a torn tail never fails: the half line is
  // simply not part of the conversation.
  fs.appendFileSync(workerFile, '{"seq":77,"id":"later-torn-fragment"');
  const readable = await transcriptOf(daemon, session.id, "worker");
  assert.equal(readable.length, worker.length, "a torn tail on a finished Session is ignored");
});

/** The index of the interrupted tool result in a worker transcript. */
function interruptIndex(entries: Awaited<ReturnType<typeof transcriptOf>>): number {
  const index = entries.findIndex(
    (entry) => entry.role === "toolResult" && /^Interrupted:/.test(textOf(entry)),
  );
  assert.ok(index >= 0, "the transcript holds the interrupted tool result");
  return index;
}

/** Fetch one Session through the API. */
async function fetchSession(daemon: DaemonHandle, id: string): Promise<{ status: number; body: unknown }> {
  return await getJson(`${daemon.url}/api/sessions/${id}`, daemon.token);
}

test("a crash with Overlay and Review views mounted leaves no stale mount: the next start unmounts them and the Sandbox resumes", async (t) => {
  const dir = tempDir(t, "pat-a-mat-recovery-mounts-");
  const home = homeDir();
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Writing notes.txt.",
          toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "hello world\n" } }],
        },
        {
          text: "Submitting.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "wrote notes.txt", report: "Wrote notes.txt in /sandbox.", artifacts: ["notes.txt"] },
            },
          ],
        },
      ],
      reviewer: [
        {
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command:
                  "echo 'crash notes' > /notes/check.txt; touch /sandbox/reviewer-ran; echo started; sleep 46",
              },
            },
          ],
        },
        {
          toolCalls: [
            { name: "accept_result", arguments: { feedback: "notes.txt is right", verification: ["read notes.txt"] } },
          ],
        },
      ],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace };
  const start = daemonStarter(home, env, t);
  let daemon = await start();

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write notes.txt with a greeting.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const root = sandboxRoot(home, session.id);

  // Wait until the reviewer's tool call is running in a Review view: by then
  // the worker's Overlay view and the round's Review view are both mounted.
  await waitFor(
    "the reviewer's Review view write to land",
    async () => {
      try {
        const names = fs.readdirSync(path.join(root, "views"));
        for (const name of names) {
          if (fs.existsSync(path.join(root, "views", name, "view", "reviewer-ran"))) return true;
        }
      } catch {
        return null;
      }
      return null;
    },
    { timeoutMs: 120_000, intervalMs: 50 },
  );
  const mountsBefore = fuseMountsUnder(home);
  assert.ok(
    mountsBefore.some((point) => point.includes(path.join("overlays", "worker", "view"))),
    `the worker's Overlay view is mounted: ${JSON.stringify(mountsBefore)}`,
  );
  assert.ok(
    mountsBefore.some((point) => point.includes(`${path.sep}views${path.sep}`)),
    `the Review view is mounted: ${JSON.stringify(mountsBefore)}`,
  );
  const reviewViewsBefore = fs.readdirSync(path.join(root, "views"));
  assert.equal(reviewViewsBefore.length, 1, "one Review view is open for the round");

  // Kill the Factory while both views are mounted. The FUSE mounts stay up
  // because their fuse-overlayfs processes are no longer its children.
  await daemon.crash();
  const mountedWhileDead = fuseMountsUnder(home);
  assert.ok(mountedWhileDead.length >= 2, `the crash left the views mounted: ${JSON.stringify(mountedWhileDead)}`);
  const mountOutput = spawnSync("mount", [], { encoding: "utf8" });
  if (mountOutput.status === 0) {
    assert.ok(
      mountOutput.stdout.includes(path.join(root, "overlays", "worker", "view")),
      "`mount` shows the orphaned Overlay mount while the daemon is dead",
    );
  }

  // A fresh daemon on the same data directory unmounts every orphan before it
  // listens and resumes the Session from its Checkpoint and transcript.
  daemon = await start();
  const oldViewDir = path.join(root, "views", reviewViewsBefore[0] as string);
  await waitFor(
    "the orphaned Review view directory to be cleaned up",
    async () => (!fs.existsSync(oldViewDir) ? true : null),
    { timeoutMs: 120_000, intervalMs: 50 },
  );
  assert.equal(
    fuseMountsUnder(home).some((point) => point.startsWith(oldViewDir)),
    false,
    "the orphaned Review view mount was unmounted",
  );

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  // The reviewer's in-flight bash call was reported as interrupted and it
  // accepted the worker's result after the restart.
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  assert.equal(toolResults(reviewer, "bash").length, 1);
  const interruptedBash = toolResults(reviewer, "bash")[0];
  assert.ok(interruptedBash !== undefined);
  assert.match(textOf(interruptedBash), /^Interrupted:/);
  assert.equal(toolResults(reviewer, "accept_result").length, 1);
  // The command itself: the dead daemon's `podman exec` client, which has the
  // command in its arguments, may take seconds to notice that it is over.
  assert.equal(processRunning("^slee[p] 46"), false, "the interrupted command is gone");

  // The resumed Session completed on the worker's Checkpoint: the Sandbox is
  // one flattened Layer with the worker's work, not the reviewer's discarded
  // view writes, and the reviewer's Notes are deleted on acceptance.
  assert.deepEqual(sandboxStack(home, session.id).length, 1);
  assert.equal(readFlattenedFile(home, session.id, "notes.txt"), "hello world\n");
  assert.equal(flattenedHas(home, session.id, "reviewer-ran"), false, "the Review view's write was discarded");
  assert.equal(fs.existsSync(path.join(root, "notes", "reviewer")), false, "the Notes were deleted on acceptance");
  assert.equal(fs.existsSync(path.join(root, "views")), false, "no Review view directory is left after flatten");
  assert.equal(fs.existsSync(path.join(root, "overlays")), false, "no Overlay directory is left after flatten");
  assert.deepEqual(fuseMountsUnder(home), [], "no FUSE mount is left after the Session completed");
  const finalMountOutput = spawnSync("mount", [], { encoding: "utf8" });
  if (finalMountOutput.status === 0) {
    assert.equal(
      finalMountOutput.stdout.includes(path.join(home, "sessions")),
      false,
      "`mount` shows no view under the data directory",
    );
  }
  await waitForNoContainers(`pat-a-mat.session=${session.id}`);
});
