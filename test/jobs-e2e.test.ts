/**
 * Seam 1: background Jobs in a real daemon with rootless Podman Containers and
 * scripted faux turns (ticket 24).
 *
 * What this file proves:
 *
 * - `bash` with `background: true` returns at once with the Job's id, while
 *   the command runs on in the Container and writes its output to a log in the
 *   Agent's scratch space;
 * - the completion message is injected at the Agent's next turn boundary — after
 *   the previous turn's results and before the next model request — exactly
 *   once, and carries the exit code;
 * - `job_output` shows a tail or a numbered line range, read from the log;
 * - `job_kill` stops a long Job's whole process group inside the Container and
 *   records the kill, and `job_status` reports what became of it;
 * - a Container is never stopped by the idle grace period while a Job of its
 *   Agent is alive, and it is stopped by the grace once the Job is over;
 * - a Job that was running across a daemon restart keeps its Container and is
 *   followed again, and a completion message that was pending across a crash is
 *   delivered exactly once after recovery;
 * - a granted Secret's value is redacted out of `job_output`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getJson, postJson, putJson, removeTestHome, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { containersWithLabel, podman } from "./helpers/podman.ts";
import {
  readTrace,
  sessionOf,
  textOf,
  toolCallsOf,
  toolResults,
  transcriptOf,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";
import type { Job, TranscriptEntry } from "../src/schema.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The exit code `bash` printed for a Job, from a `job_status` or completion message. */
function completionEntries(entries: readonly TranscriptEntry[]): TranscriptEntry[] {
  return entries.filter((entry) => entry.purpose === "job-completed");
}

/**
 * How many idle-grace Container stops the daemon has logged so far. The log is
 * global to the daemon, so a test that cares about one window counts the
 * occurrences before and after it (R3): an idle Agent whose previous turn
 * started a Container can legitimately have it stopped in the gap before its
 * next message arrives.
 */
function idleStopsLogged(daemon: DaemonHandle): number {
  return daemon.output().match(/was stopped after/g)?.length ?? 0;
}

/**
 * A background Job that runs until the test touches `<scratch>/release` on the
 * host: the Job's end is then the test's to time, not the host load's (R3: a
 * fixed 6–8 s `sleep` could end before the test's own pause or check on a
 * stalled host).
 */
const WAIT_FOR_RELEASE = "sh -c 'while [ ! -f /scratch/release ]; do sleep 0.1; done; echo done'";

/** Release a Job started with {@link WAIT_FOR_RELEASE}: create the file in the Agent's scratch bind mount. */
function releaseJob(daemon: DaemonHandle, sessionId: string, slot: string): void {
  const file = path.join(daemon.home, "sessions", sessionId, "agents", slot, "scratch", "release");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "go\n");
}

/** One Agent's Jobs, through `GET /api/sessions/{id}/agents/{slot}/jobs`. */
async function jobsOf(daemon: DaemonHandle, sessionId: string, slot: string): Promise<Job[]> {
  const { status, body } = await getJson(
    `${daemon.url}/api/sessions/${sessionId}/agents/${slot}/jobs`,
    daemon.token,
  );
  assert.equal(status, 200, `jobs: ${JSON.stringify(body)}`);
  return (body as { jobs: Job[] }).jobs;
}

/** A `sleep` in a shell command: the Job's process, looked for in `/proc` inside the Container. */
function processScan(pattern: string): string {
  return [
    "found=none",
    'for p in /proc/[0-9]*; do',
    '  c=$(tr "\\0" " " < "$p/cmdline" 2>/dev/null) || continue',
    `  case "$c" in *"${pattern}"*) found="$p $c";; esac`,
    "done",
    'echo "found=$found"',
  ].join("\n");
}

/** A daemon starter on a fixed data directory: the test's `after` hook stops it, then removes the home. */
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

/** Wait for one of an Agent's Jobs to reach a status, returning it. */
async function waitForJob(
  daemon: DaemonHandle,
  sessionId: string,
  slot: string,
  id: string,
  statuses: string[],
  timeoutMs = 120_000,
): Promise<Job> {
  return await waitFor(
    `job ${id} to be ${statuses.join(" or ")}`,
    async () => {
      const job = (await jobsOf(daemon, sessionId, slot)).find((entry) => entry.id === id);
      return job !== undefined && statuses.includes(job.status) ? job : null;
    },
    { timeoutMs },
  );
}

test("a background Job returns at once, reports its exit code at the next turn boundary, and job_output reads its log", async (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-e2e-");
  const trace = path.join(dir, "trace.jsonl");
  const workerTurns = [
    // 1: warm the Container (its lazy start is not part of the Job's timing).
    { toolCalls: [{ id: "warm", name: "bash", arguments: { command: "echo warm" } }] },
    // 2: the background Job: it prints two lines and exits 7 after 1.5 s.
    {
      toolCalls: [
        {
          id: "start",
          name: "bash",
          arguments: { command: "sh -c 'echo one; sleep 1.5; echo two; exit 7'", background: true },
        },
      ],
    },
    // 3: other work while the Job runs: a foreground command that lasts longer
    // than the Job, so the Job ends while this turn is in flight.
    { toolCalls: [{ id: "other", name: "bash", arguments: { command: "sleep 2.5; echo waited" } }] },
    // 4: the turn ends without a tool call: the Factory's turn boundary.
    { text: "The job has not reported back yet." },
    // 5: the answer to the completion message: read the Job's log three ways.
    {
      toolCalls: [
        { id: "status", name: "job_status", arguments: { job_id: "job-1" } },
        { id: "tail", name: "job_output", arguments: { job_id: "job-1", tail: 1 } },
        { id: "range", name: "job_output", arguments: { job_id: "job-1", from: 1, to: 1 } },
        { id: "whole", name: "job_output", arguments: { job_id: "job-1" } },
      ],
    },
    // 6: submit.
    {
      toolCalls: [
        {
          id: "submit",
          name: "submit_result",
          arguments: {
            summary: "ran a background job",
            report: "Started a background Job, read its log and its exit code.",
            artifacts: [],
          },
        },
      ],
    },
  ];
  const reviewerTurns = [
    { toolCalls: [{ id: "accept", name: "accept_result", arguments: { feedback: "good", verification: ["read the job log"] } }] },
  ];
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: workerTurns, reviewer: reviewerTurns } });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Start a slow command in the background and watch it.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, `launch: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  // ---- the Job ------------------------------------------------------------
  const jobs = await jobsOf(daemon, session.id, "worker");
  assert.equal(jobs.length, 1, `the Agent has one Job: ${JSON.stringify(jobs)}`);
  const job = jobs[0] as Job;
  assert.equal(job.id, "job-1");
  assert.equal(job.slot, "worker");
  assert.equal(job.status, "failed");
  assert.equal(job.exitCode, 7, "the Job's exit code is on its record");
  assert.equal(job.logPath, "/scratch/jobs/job-1.log");
  assert.equal(job.command, "sh -c 'echo one; sleep 1.5; echo two; exit 7'");
  assert.equal(job.completionDelivered, true, "the completion message reached the Agent");
  assert.ok(job.finishedAt !== null);

  // ---- the transcript -----------------------------------------------------
  const worker = await transcriptOf(daemon, session.id, "worker");
  const bashResults = toolResults(worker, "bash");
  const startResult = bashResults[1] as TranscriptEntry;
  const startText = textOf(startResult);
  assert.match(startText, /Started background job job-1 \(log: \/scratch\/jobs\/job-1\.log\)/, JSON.stringify(startText));

  // The call returned before the command finished, and quickly: the tool
  // result was recorded under a second after the call was made, while the Job
  // still had its 1.5 s sleep ahead of it — the Job was running at that moment.
  const startCall = worker.find(
    (entry) => entry.role === "assistant" && toolCallsOf(entry).some((call) => call.name === "bash") &&
      JSON.stringify(entry.message).includes('"background":true'),
  ) as TranscriptEntry;
  assert.ok(startCall !== undefined, "the assistant turn that started the Job");
  const callMs = Date.parse(startResult.at) - Date.parse(startCall.at);
  assert.ok(callMs >= 0 && callMs < 1_000, `the bash call returned ${callMs} ms after it was made`);
  assert.ok(
    Date.parse(job.finishedAt as string) - Date.parse(startResult.at) > 1_000,
    `the bash call returned at ${startResult.at}, the Job ended at ${job.finishedAt}: it must return first`,
  );
  assert.ok(
    Date.parse(job.startedAt) <= Date.parse(startResult.at),
    "the Job was already recorded as running when the call returned",
  );

  // The completion message: exactly one, with the exit code, at the turn
  // boundary after the previous turn's results and before the next model request.
  const notices = completionEntries(worker);
  assert.equal(notices.length, 1, "exactly one completion message");
  const notice = notices[0] as TranscriptEntry;
  assert.equal(notice.source, "factory");
  assert.equal(notice.role, "user");
  assert.equal(notice.jobId, "job-1");
  const noticeText = textOf(notice);
  assert.match(noticeText, /Background job job-1 finished: status failed, exit code 7\./);
  assert.match(noticeText, /job_output \{"job_id": "job-1"\}/);
  const noticeIndex = worker.indexOf(notice);
  const otherResult = bashResults[2] as TranscriptEntry;
  assert.equal(textOf(otherResult).trim(), "waited");
  assert.ok(
    otherResult.seq < notice.seq,
    `the completion message comes after the previous turn's tool result (${otherResult.seq} < ${notice.seq})`,
  );
  const before = worker[noticeIndex - 1] as TranscriptEntry;
  assert.equal(before.role, "assistant");
  assert.equal(before.purpose, undefined);
  assert.match(textOf(before), /has not reported back yet/);
  const after = worker[noticeIndex + 1] as TranscriptEntry;
  assert.equal(after.role, "assistant", "the next entry is the model's answer to the completion message");
  const answered = (after.message as { content?: Array<{ type?: string; name?: string }> }).content ?? [];
  assert.deepEqual(
    answered.filter((block) => block.type === "toolCall").map((block) => block.name),
    ["job_status", "job_output", "job_output", "job_output"],
    "the model answered the completion message with the Job tools",
  );

  // The model was sent the completion message before that request, and in no
  // earlier request: the trace is the record of what the provider received.
  const requests = readTrace(trace).filter((line) => line.slot === "worker");
  const carriers = requests.filter((line) =>
    line.messages.some((message) => (message.text ?? "").includes("Background job job-1 finished")),
  );
  assert.ok(carriers.length >= 1, "the model was sent the completion message");
  const carried = carriers[0] as (typeof requests)[number];
  const last = carried.messages[carried.messages.length - 1] as { role: string; text?: string };
  assert.equal(last.role, "user", "the completion message is the newest thing the model was told");
  assert.match(last.text ?? "", /exit code 7/);
  const carrierIndex = requests.indexOf(carried);
  assert.ok(
    requests
      .slice(0, carrierIndex)
      .every((line) => line.messages.every((message) => !(message.text ?? "").includes("Background job"))),
    "no earlier request had the completion message",
  );
  // Once delivered it stays in the conversation, so the following requests carry it too.
  assert.equal(
    requests.slice(carrierIndex).every((line) =>
      line.messages.some((message) => (message.text ?? "").includes("Background job job-1 finished")),
    ),
    true,
    "every later request of the conversation carries the completion message once",
  );
  assert.equal(
    carried.messages.filter((message) => (message.text ?? "").includes("Background job job-1 finished")).length,
    1,
    "and it is in the request exactly once",
  );

  // ---- job_status and job_output -----------------------------------------
  const statusResult = toolResults(worker, "job_status")[0] as TranscriptEntry;
  assert.match(textOf(statusResult), /job-1: failed \(exit code 7\)/);
  assert.match(textOf(statusResult), /log: \/scratch\/jobs\/job-1\.log/);
  const outputResults = toolResults(worker, "job_output").map((entry) => textOf(entry));
  assert.equal(outputResults.length, 3);
  // tail: 1 — the last line only.
  assert.match(outputResults[0] as string, /last 1 line of \/scratch\/jobs\/job-1\.log/);
  assert.match(outputResults[0] as string, /\ntwo\n/);
  assert.equal((outputResults[0] as string).includes("one"), false, "a tail of 1 line leaves the first line out");
  // from 1 to 1 — a numbered line range.
  assert.match(outputResults[1] as string, /lines 1-1 of \/scratch\/jobs\/job-1\.log/);
  assert.match(outputResults[1] as string, /\n1\tone\n/);
  // the default tail (50 lines) holds both lines.
  const whole = outputResults[2] as string;
  assert.match(whole, /last 2 lines of \/scratch\/jobs\/job-1\.log/);
  assert.match(whole, /\none\ntwo$/);

  // The Job's output is in the Agent's scratch space on the host too.
  const logFile = path.join(daemon.home, "sessions", session.id, "agents", "worker", "scratch", "jobs", "job-1.log");
  assert.equal(fs.readFileSync(logFile, "utf8"), "one\ntwo\n");

  // No Container is left behind once the Session is over.
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), []);
});

test("job_kill stops a long Job's whole process group in its Container and records the kill", async (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-kill-");
  const workerTurns = [
    { toolCalls: [{ id: "warm", name: "bash", arguments: { command: "echo warm" } }] },
    { toolCalls: [{ id: "start", name: "bash", arguments: { command: "sleep 120", background: true } }] },
    { toolCalls: [{ id: "status", name: "job_status", arguments: { job_id: "job-1" } }] },
    { toolCalls: [{ id: "kill", name: "job_kill", arguments: { job_id: "job-1" } }] },
    { toolCalls: [{ id: "scan", name: "bash", arguments: { command: processScan("slee[p] 120") } }] },
    {
      toolCalls: [
        {
          id: "submit",
          name: "submit_result",
          arguments: { summary: "killed a job", report: "Started a long Job and killed it.", artifacts: [] },
        },
      ],
    },
  ];
  const reviewerTurns = [
    { toolCalls: [{ id: "accept", name: "accept_result", arguments: { feedback: "good", verification: [] } }] },
  ];
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: workerTurns, reviewer: reviewerTurns } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Start a long command and kill it.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const jobs = await jobsOf(daemon, session.id, "worker");
  const job = jobs[0] as Job;
  assert.equal(job.id, "job-1");
  assert.equal(job.status, "killed");
  assert.ok(job.exitCode === 143 || job.exitCode === 137, `the kill's exit code: ${String(job.exitCode)}`);
  assert.equal(job.completionDelivered, false, "a Job the Agent killed itself sends no completion message");
  // The kill was bounded: the Job ended when it was killed, not two minutes later.
  const ran = Date.parse(job.finishedAt as string) - Date.parse(job.startedAt);
  assert.ok(ran < 30_000, `the Job ran for ${ran} ms: job_kill returned as soon as the process was gone`);

  const worker = await transcriptOf(daemon, session.id, "worker");
  assert.deepEqual(completionEntries(worker), [], "no completion message for a killed Job");
  const statusResult = toolResults(worker, "job_status")[0] as TranscriptEntry;
  assert.match(textOf(statusResult), /job-1: running/);
  const killResult = toolResults(worker, "job_kill")[0] as TranscriptEntry;
  assert.equal((killResult.message as { isError?: boolean }).isError === true, false, textOf(killResult));
  assert.match(textOf(killResult), /killed job-1 \(exit code 14[37]\)/);
  // The process is gone inside the Container: no `sleep 120` is left anywhere.
  const scan = textOf(toolResults(worker, "bash")[2] as TranscriptEntry);
  assert.match(scan, /found=none/, `a leftover process: ${scan}`);
  // The Job's own log and exit file are in the Agent's scratch space.
  const exitFile = path.join(daemon.home, "sessions", session.id, "agents", "worker", "scratch", "jobs", "job-1.exit");
  assert.match(fs.readFileSync(exitFile, "utf8").trim(), /^14[37]$/);

  // Nothing of the Job is left running in the daemon's Containers either.
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), []);
});

test("the idle grace period does not stop a Container with a live Job, and stops it once the Job is over", async (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-grace-");
  const workerTurns = [
    // 1: warm the Container.
    { toolCalls: [{ id: "warm", name: "bash", arguments: { command: "echo warm" } }] },
    // 2: submit, so the Session reaches `awaiting_final_approval`; the
    // Checkpoint freeze replaces the worker's Container, so the Job is started
    // afterwards, by the worker's answer to an Operator's message.
    {
      toolCalls: [
        {
          id: "submit",
          name: "submit_result",
          arguments: { summary: "nothing to report yet", report: "I will wait for instructions.", artifacts: [] },
        },
      ],
    },
    // 3-4: the Operator asks for a background Job that runs until the test
    // releases it. The human turn ends with the Agent idle at
    // `awaiting_final_approval` and the Job running.
    {
      toolCalls: [
        { id: "start", name: "bash", arguments: { command: WAIT_FOR_RELEASE, background: true } },
      ],
    },
    { text: "Started the Job; it reports back when it ends." },
    // 5-6: after the Job ended, a second operator message delivers the pending
    // completion message first and then the message itself.
    { text: "The Job finished, exit code 0." },
    { text: "Nothing more to add." },
  ];
  const reviewerTurns = [
    { toolCalls: [{ id: "accept", name: "accept_result", arguments: { feedback: "good", verification: [] } }] },
  ];
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: workerTurns, reviewer: reviewerTurns } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  // A short idle grace: 0.5 s.
  const settings = await putJson(`${daemon.url}/api/settings`, daemon.token, { idleGraceSeconds: 0.5 });
  assert.equal(settings.status, 200, JSON.stringify(settings.body));

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Wait for instructions.",
    model: "faux/m1",
    autoApproveFinal: false,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const awaiting = await waitForStatus(daemon, session.id, ["awaiting_final_approval", "failed"]);
  assert.equal(awaiting.status, "awaiting_final_approval", `the Session failed: ${awaiting.error ?? ""}`);

  // The Operator asks the worker for a long background Job: a human turn
  // starts it and ends, leaving the Agent idle at `awaiting_final_approval`.
  const asked = await postJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/messages`, daemon.token, {
    text: "Start a slow command in the background.",
  });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  await waitForJob(daemon, session.id, "worker", "job-1", ["running"]);
  await waitFor(
    "the worker's Container to be up with its Job running",
    async () => {
      const current = sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
      return current.agents.find((agent) => agent.slot === "worker")?.container === "running" ? current : null;
    },
    { timeoutMs: 120_000, intervalMs: 50 },
  );

  // Past the idle grace by a wide margin, the Container is still there: its
  // Agent has a live Job. The stops counted from here on are the ones this
  // window cares about: a stop logged before the Job started (the idle spell
  // between the earlier submission's turn and this message) is legitimate.
  const stopsBeforeWindow = idleStopsLogged(daemon);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const stillRunning = (await jobsOf(daemon, session.id, "worker"))[0] as Job;
  assert.equal(stillRunning.status, "running", "the Job still runs");
  const midway = sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
  assert.equal(midway.status, "awaiting_final_approval");
  assert.equal(
    midway.agents.find((agent) => agent.slot === "worker")?.container,
    "running",
    "the idle grace period did not stop the Container of an Agent with a live Job",
  );
  assert.equal(
    idleStopsLogged(daemon),
    stopsBeforeWindow,
    "no Container was stopped while its Agent was idle with a live Job",
  );

  // The test releases the Job: its completion message is pending (no turn
  // boundary has come) and the grace period runs out for real now.
  releaseJob(daemon, session.id, "worker");
  const ended = await waitForJob(daemon, session.id, "worker", "job-1", ["exited", "failed"]);
  assert.equal(ended.status, "exited");
  assert.equal(ended.exitCode, 0);
  assert.equal(ended.completionDelivered, false, "the Agent has not had a turn boundary yet");
  await waitFor(
    "the worker's Container to be stopped after the Job ended and the grace ran out",
    async () => {
      const current = sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
      return current.agents.find((agent) => agent.slot === "worker")?.container === "stopped" ? current : null;
    },
    { timeoutMs: 120_000, intervalMs: 100 },
  );
  // `podman rm` resolves before `podman ps` always agrees under a stalled
  // host: wait for the list to be empty (the condition the test asserts).
  await waitFor(
    "the stopped Container to be gone from podman",
    async () => ((await containersWithLabel(`pat-a-mat.session=${session.id}`)).length === 0 ? true : null),
    { timeoutMs: 120_000, intervalMs: 100 },
  );
  assert.ok(
    idleStopsLogged(daemon) > stopsBeforeWindow,
    "the idle grace then stopped the Container and logged it",
  );

  // A human message wakes the worker: the pending completion message is
  // delivered at that turn boundary — before the Operator's message — once.
  const sent = await postJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/messages`, daemon.token, {
    text: "How did the job go?",
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const delivered = await waitFor(
    "the worker's completion message to be delivered",
    async () => {
      const entries = await transcriptOf(daemon, session.id, "worker");
      return completionEntries(entries).length > 0 && entries.some((entry) => entry.purpose === "human") ? entries : null;
    },
    { timeoutMs: 120_000, intervalMs: 100 },
  );
  const notices = completionEntries(delivered);
  assert.equal(notices.length, 1, "exactly one completion message");
  assert.match(textOf(notices[0] as TranscriptEntry), /Background job job-1 finished: status exited, exit code 0\./);
  const noticeIndex = delivered.indexOf(notices[0] as TranscriptEntry);
  const humanIndex = delivered.findIndex(
    (entry) => entry.purpose === "human" && textOf(entry).includes("How did the job go?"),
  );
  assert.ok(humanIndex > noticeIndex, "the completion message went out before the Operator's message");
  assert.equal((await jobsOf(daemon, session.id, "worker"))[0]?.completionDelivered, true);

  // Final approval ends the Session.
  const approved = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const done = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}`);
});

test("the idle grace period does not stop a paused Session's Container with a live Job", async (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-grace-paused-");
  const workerTurns = [
    { toolCalls: [{ id: "warm", name: "bash", arguments: { command: "echo warm" } }] },
    {
      toolCalls: [
        { id: "start", name: "bash", arguments: { command: WAIT_FOR_RELEASE, background: true } },
      ],
    },
    // This turn's request lasts longer than the pause takes to arrive; when it
    // ends the phase wants a nudge, the Agent parks at the pause gate and is
    // idle — with its Container up and its Job alive.
    { text: "Waiting for the Job.", delayMs: 1_200 },
    // Spare turns: if a stalled host makes the pause arrive after the turn
    // above ended, the next nudge is answered by these (each slow) until the
    // pause gate holds the Agent. Once paused no turn is consumed, and the
    // Session is never resumed here.
    { text: "Still waiting for the Job.", delayMs: 4_000 },
    { text: "Waiting.", delayMs: 4_000 },
    { text: "Waiting still.", delayMs: 4_000 },
  ];
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: workerTurns, reviewer: [] } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const settings = await putJson(`${daemon.url}/api/settings`, daemon.token, { idleGraceSeconds: 0.5 });
  assert.equal(settings.status, 200, JSON.stringify(settings.body));

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run a slow command in the background.",
    model: "faux/m1",
    autoApproveFinal: false,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const stopsBeforeWindow = idleStopsLogged(daemon);
  await waitForJob(daemon, session.id, "worker", "job-1", ["running"]);

  // Pause the Session while the Job runs: the Agent parks at the pause gate
  // and is idle, and its Container would stop once the grace ran out — if it
  // had no live Job.
  const paused = await postJson(`${daemon.url}/api/sessions/${session.id}/pause`, daemon.token, {});
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  // Long enough for the request in flight to end, the Agent to park and the
  // grace period (0.5 s) to run out while the Job still runs (the test
  // releases it only after these checks).
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const midway = sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
  assert.equal(midway.paused, true);
  assert.equal(midway.status, "worker_working", "the paused Session parks in its phase");
  assert.equal(
    midway.agents.find((agent) => agent.slot === "worker")?.container,
    "running",
    "a paused Session's Container with a live Job is not stopped",
  );
  assert.equal((await jobsOf(daemon, session.id, "worker"))[0]?.status, "running");
  assert.equal(
    idleStopsLogged(daemon),
    stopsBeforeWindow,
    "no Container was stopped while the paused Agent still had a live Job",
  );

  // The test releases the Job; the grace period runs out; the Container is
  // stopped.
  releaseJob(daemon, session.id, "worker");
  const ended = await waitForJob(daemon, session.id, "worker", "job-1", ["exited", "failed"], 120_000);
  assert.equal(ended.exitCode, 0);
  await waitFor(
    "the paused worker's Container to be stopped once its Job is over",
    async () => {
      const current = sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
      return current.agents.find((agent) => agent.slot === "worker")?.container === "stopped" ? current : null;
    },
    { timeoutMs: 120_000, intervalMs: 100 },
  );
  await waitFor(
    "the paused Agent's stopped Container to be gone from podman",
    async () => ((await containersWithLabel(`pat-a-mat.session=${session.id}`)).length === 0 ? true : null),
    { timeoutMs: 120_000, intervalMs: 100 },
  );
  assert.ok(
    idleStopsLogged(daemon) > stopsBeforeWindow,
    "the idle grace then stopped the paused Agent's Container and logged it",
  );
  assert.equal((await jobsOf(daemon, session.id, "worker"))[0]?.completionDelivered, false, "nothing was delivered while paused");

  // Abort ends the Session; the pending completion message is never delivered
  // to an aborted Session.
  const aborted = await postJson(`${daemon.url}/api/sessions/${session.id}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  assert.equal(sessionOf(aborted.body).status, "aborted");
});

test("a completion message that was pending across a crash is delivered exactly once after recovery", async (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-recover-notice-");
  const home = fs.mkdtempSync(path.join(dir, "home-"));
  const workerTurns = [
    { toolCalls: [{ id: "warm", name: "bash", arguments: { command: "echo warm" } }] },
    // The Job exits 7 almost at once; the next model request is slow, so the
    // Job ends while that request is in flight and the daemon is killed before
    // the turn boundary.
    {
      toolCalls: [
        { id: "start", name: "bash", arguments: { command: "sh -c 'echo one; exit 7'", background: true } },
      ],
    },
    { text: "Thinking about the job.", delayMs: 4_000 },
    // The answer to the completion message (served on the resumed replay too).
    { text: "The job is done, nothing to add.", delayMs: 0 },
    { text: "Still nothing.", delayMs: 0 },
  ];
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: workerTurns, reviewer: [] } });
  const start = daemonStarter(home, { PAT_A_MAT_FAUX_SCRIPT: scriptFile }, t);
  let daemon = await start();

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Start a quick background Job.",
    model: "faux/m1",
    autoApproveFinal: false,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);

  // The Job ends while the worker's next model request is still streaming.
  const ended = await waitForJob(daemon, session.id, "worker", "job-1", ["failed"]);
  assert.equal(ended.exitCode, 7);
  assert.equal(ended.completionDelivered, false, "the completion message is still pending");
  // The turn never completed: the daemon is killed mid-request.
  await daemon.crash();

  // The restarted daemon recovers the Session; the pending completion message
  // reaches the Agent at its next turn boundary and exactly once.
  daemon = await start();
  const entries = await waitFor(
    "the worker's completion message to be delivered after the restart",
    async () => {
      const list = await transcriptOf(daemon, session.id, "worker");
      return completionEntries(list).length > 0 ? list : null;
    },
    { timeoutMs: 180_000, intervalMs: 200 },
  );
  const notices = completionEntries(entries);
  assert.equal(notices.length, 1, "the completion message is delivered once");
  const notice = notices[0] as TranscriptEntry;
  assert.equal(notice.jobId, "job-1");
  assert.match(textOf(notice), /Background job job-1 finished: status failed, exit code 7\./);
  const noticeIndex = entries.indexOf(notice);
  assert.equal((entries[noticeIndex - 1] as TranscriptEntry).role, "assistant", "the message follows the turn before it");
  const after = entries[noticeIndex + 1] as TranscriptEntry;
  assert.equal(after.role, "assistant", "and precedes the model's answer to it");
  // It is still exactly one message after the resumed Agent has carried on.
  await waitFor(
    "the worker's answer to the completion message",
    async () => {
      const list = await transcriptOf(daemon, session.id, "worker");
      return list.length > noticeIndex + 2 ? list : null;
    },
    { timeoutMs: 120_000, intervalMs: 200 },
  );
  const later = await transcriptOf(daemon, session.id, "worker");
  assert.equal(completionEntries(later).length, 1, "and it is never sent a second time");
  const jobAfter = (await jobsOf(daemon, session.id, "worker"))[0] as Job;
  assert.equal(jobAfter.completionDelivered, true);
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), [], "the resumed worker's Container is gone again");
  // Let the Session finish so the factory closes cleanly.
  await postJson(`${daemon.url}/api/sessions/${session.id}/abort`, daemon.token, {});
});

test("a Job still running when the daemon crashes keeps its Container, is followed again, and reports once after the restart", async (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-recover-running-");
  const home = fs.mkdtempSync(path.join(dir, "home-"));
  const workerTurns = [
    { toolCalls: [{ id: "warm", name: "bash", arguments: { command: "echo warm" } }] },
    // Submit first: a Checkpoint freeze replaces the worker's Container, so
    // the Job has to start afterwards — in a human turn at
    // `awaiting_final_approval`, which leaves the Agent idle with its Job
    // running in the Container that is up.
    {
      toolCalls: [
        {
          id: "submit",
          name: "submit_result",
          arguments: { summary: "nothing yet", report: "Waiting for instructions.", artifacts: [] },
        },
      ],
    },
    {
      toolCalls: [
        { id: "start", name: "bash", arguments: { command: "sh -c 'sleep 8; echo done; exit 5'", background: true } },
      ],
    },
    { text: "Started the Job." },
    // After the restart: the completion message is delivered first, then the
    // Operator's message.
    { text: "The Job ended with exit code 5." },
    { text: "Nothing more to add." },
  ];
  const reviewerTurns = [
    { toolCalls: [{ id: "accept", name: "accept_result", arguments: { feedback: "good", verification: [] } }] },
  ];
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: workerTurns, reviewer: reviewerTurns } });
  const start = daemonStarter(home, { PAT_A_MAT_FAUX_SCRIPT: scriptFile }, t);
  let daemon = await start();
  // A short idle grace: after the restart the idle monitor must not stop the
  // Container that still has a live Job.
  const settings = await putJson(`${daemon.url}/api/settings`, daemon.token, { idleGraceSeconds: 0.5 });
  assert.equal(settings.status, 200, JSON.stringify(settings.body));

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Wait for instructions.",
    model: "faux/m1",
    autoApproveFinal: false,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const awaiting = await waitForStatus(daemon, session.id, ["awaiting_final_approval", "failed"]);
  assert.equal(awaiting.status, "awaiting_final_approval", `the Session failed: ${awaiting.error ?? ""}`);
  const asked = await postJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/messages`, daemon.token, {
    text: "Start a slow command in the background.",
  });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  await waitForJob(daemon, session.id, "worker", "job-1", ["running"]);
  await waitFor(
    "the worker's Container to be up with its Job running",
    async () => {
      const current = sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
      return current.agents.find((agent) => agent.slot === "worker")?.container === "running" ? current : null;
    },
    { timeoutMs: 120_000, intervalMs: 50 },
  );
  const running = (await jobsOf(daemon, session.id, "worker"))[0] as Job;
  assert.equal(running.status, "running");
  const containerName = `pat-a-mat-${session.id}-worker`;
  const before = (await podman(["ps", "-a", "--filter", `name=${containerName}`, "--format", "{{.ID}}"])).stdout
    .toString("utf8")
    .trim();
  assert.notEqual(before, "", "the worker's Container is there before the crash");

  // Crash the daemon: the Container and the Job's process are still there.
  await daemon.crash();
  daemon = await start();

  // The restarted daemon adopted the Container instead of replacing it, and it
  // keeps it: the Job's process is inside it.
  const after = (await podman(["ps", "-a", "--filter", `name=${containerName}`, "--format", "{{.ID}}"])).stdout
    .toString("utf8")
    .trim();
  assert.equal(after, before, "the same Container survived the restart: it was adopted, not replaced");
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(
    (await jobsOf(daemon, session.id, "worker"))[0]?.status,
    "running",
    "the Job is still running after the restart",
  );
  const kept = sessionOf((await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token)).body);
  assert.equal(
    kept.agents.find((agent) => agent.slot === "worker")?.container,
    "running",
    "the restarted daemon did not stop the Container of a live Job",
  );
  const stillThere = (await podman(["ps", "-a", "--filter", `name=${containerName}`, "--format", "{{.ID}}"])).stdout
    .toString("utf8")
    .trim();
  assert.equal(stillThere, before, "the idle grace period did not remove the kept Container");

  // The Job ends on its own: it is followed again, and its completion message
  // waits for the Agent's next turn boundary (the Session is at
  // `awaiting_final_approval`, so it is delivered when the Operator's message
  // wakes the worker).
  const ended = await waitForJob(daemon, session.id, "worker", "job-1", ["failed", "exited", "interrupted"], 120_000);
  assert.equal(ended.status, "failed", `the Job survived the restart and ended by itself: ${JSON.stringify(ended)}`);
  assert.equal(ended.exitCode, 5);
  assert.equal(ended.completionDelivered, false);
  const sent = await postJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/messages`, daemon.token, {
    text: "Did the job finish?",
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const entries = await waitFor(
    "the completion message of the Job that crossed the restart",
    async () => {
      const list = await transcriptOf(daemon, session.id, "worker");
      return completionEntries(list).length > 0 ? list : null;
    },
    { timeoutMs: 120_000, intervalMs: 200 },
  );
  const notices = completionEntries(entries);
  assert.equal(notices.length, 1, "exactly one completion message");
  assert.match(textOf(notices[0] as TranscriptEntry), /Background job job-1 finished: status failed, exit code 5\./);
  assert.equal((await jobsOf(daemon, session.id, "worker"))[0]?.completionDelivered, true);
  await postJson(`${daemon.url}/api/sessions/${session.id}/abort`, daemon.token, {});
  await waitFor(
    "the aborted Session's Container to be removed",
    async () => ((await containersWithLabel(`pat-a-mat.session=${session.id}`)).length === 0 ? true : null),
    { timeoutMs: 120_000, intervalMs: 100 },
  );
});

test("job_output and the completion message never carry a granted Secret's value", async (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-redact-");
  const value = "sk-live-JOB-SECRET-0123456789";
  const workerTurns = [
    { toolCalls: [{ id: "warm", name: "bash", arguments: { command: "echo warm" } }] },
    {
      toolCalls: [
        {
          id: "start",
          name: "bash",
          arguments: {
            command: 'sh -c \'echo "before $JOB_SECRET_VALUE after"; sleep 1; echo "the value again: $JOB_SECRET_VALUE"; exit 4\'',
            background: true,
          },
        },
      ],
    },
    // Wait for the Job with a foreground command that outlasts it, then end the
    // turn: the completion message arrives at the boundary after it.
    { toolCalls: [{ id: "wait", name: "bash", arguments: { command: "sleep 2; echo waited" } }] },
    { text: "Waiting for the job." },
    { toolCalls: [{ id: "read", name: "job_output", arguments: { job_id: "job-1", tail: 10 } }] },
    {
      toolCalls: [
        {
          id: "submit",
          name: "submit_result",
          arguments: { summary: "read the log", report: "Read the Job's log; the Secret was redacted.", artifacts: [] },
        },
      ],
    },
  ];
  const reviewerTurns = [
    { toolCalls: [{ id: "accept", name: "accept_result", arguments: { feedback: "good", verification: [] } }] },
  ];
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: workerTurns, reviewer: reviewerTurns } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const created = await postJson(`${daemon.url}/api/secrets`, daemon.token, { name: "JOB_SECRET_VALUE", value });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Print the granted Secret in a background Job.",
    model: "faux/m1",
    autoApproveFinal: true,
    secrets: ["JOB_SECRET_VALUE"],
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  // The Job itself ran with the granted Secret (the log file on the host holds
  // the value: it is the Agent's own scratch space), and `job_output` returns
  // the redacted text.
  const logFile = path.join(daemon.home, "sessions", session.id, "agents", "worker", "scratch", "jobs", "job-1.log");
  assert.match(fs.readFileSync(logFile, "utf8"), new RegExp(`before ${value} after`), "the Job's command saw the Secret");
  const worker = await transcriptOf(daemon, session.id, "worker");
  const outputText = textOf(toolResults(worker, "job_output")[0] as TranscriptEntry);
  assert.match(outputText, /before \[REDACTED:JOB_SECRET_VALUE\] after/);
  assert.match(outputText, /the value again: \[REDACTED:JOB_SECRET_VALUE\]/);
  const notice = completionEntries(worker)[0] as TranscriptEntry;
  assert.match(textOf(notice), /Background job job-1 finished: status failed, exit code 4\./);
  assert.equal(textOf(notice).includes(value), false, "the completion message carries no Secret value");
  // Nothing the Agent (or the Dashboard) can read holds the value.
  const transcript = fs.readFileSync(
    path.join(daemon.home, "sessions", session.id, "agents", "worker", "transcript.jsonl"),
    "utf8",
  );
  assert.equal(transcript.includes(value), false, "the transcript holds no Secret value");
  assert.equal(daemon.output().includes(value), false, "the daemon log holds no Secret value");
});

test("a Job whose Container is removed mid-run is interrupted, and the Agent is told at its next turn boundary", async (t) => {
  const dir = tempDir(t, "pat-a-mat-jobs-interrupted-");
  const workerTurns = [
    { toolCalls: [{ id: "warm", name: "bash", arguments: { command: "echo warm" } }] },
    // A long Job: it is still running when the worker submits, and a
    // Checkpoint freeze replaces the worker's Container.
    { toolCalls: [{ id: "start", name: "bash", arguments: { command: "sleep 90", background: true } }] },
    {
      toolCalls: [
        {
          id: "submit",
          name: "submit_result",
          arguments: { summary: "a Job is running", report: "Submitted with a Job in flight.", artifacts: [] },
        },
      ],
    },
    // The reviewer asks for changes: the worker's next phase runs, and its turn
    // boundary carries the interrupted Job's completion message.
    { text: "Checking on the Job.", delayMs: 0 },
    {
      toolCalls: [
        {
          id: "submit-2",
          name: "submit_result",
          arguments: { summary: "resubmitted", report: "The Job did not survive the Checkpoint.", artifacts: [] },
        },
      ],
    },
  ];
  const reviewerTurns = [
    {
      toolCalls: [
        {
          id: "changes",
          name: "request_result_changes",
          arguments: { feedback: "say more", required: ["mention the Job"] },
        },
      ],
    },
    { toolCalls: [{ id: "accept", name: "accept_result", arguments: { feedback: "good", verification: [] } }] },
  ];
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: workerTurns, reviewer: reviewerTurns } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Start a long Job and submit.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  // The Job was interrupted when the Checkpoint freeze removed its Container:
  // no exit code, and the Agent was told at its next turn boundary.
  const job = (await jobsOf(daemon, session.id, "worker"))[0] as Job;
  assert.equal(job.id, "job-1");
  assert.equal(job.status, "interrupted");
  assert.equal(job.exitCode, null);
  assert.equal(job.completionDelivered, true);
  const worker = await transcriptOf(daemon, session.id, "worker");
  const notices = completionEntries(worker);
  assert.equal(notices.length, 1, "exactly one completion message");
  const noticeText = textOf(notices[0] as TranscriptEntry);
  assert.match(noticeText, /Background job job-1 was interrupted: its Container was removed before the command finished/);
  assert.match(noticeText, /there is no exit code/);
  assert.equal(noticeText.includes("sleep 90"), true, "the message names the command");
  const noticeIndex = worker.indexOf(notices[0] as TranscriptEntry);
  const before = worker[noticeIndex - 1] as TranscriptEntry;
  assert.equal(before.role, "assistant", "the message follows the turn before it");
  assert.match(textOf(before), /Checking on the Job\./);
  const after = worker[noticeIndex + 1] as TranscriptEntry;
  assert.equal(after.role, "assistant", "and precedes the model's answer to it");

  // The Job's process died with its Container: nothing of this Session is left.
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${session.id}`), []);
});
