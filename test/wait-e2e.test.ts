/**
 * Seam 1: `wait` and the event bus end to end (ticket 25) — a real daemon,
 * real rootless Podman Containers per Agent, and scripted faux turns.
 *
 * One test per wake source of ticket 25, plus the Provider-slot rule:
 *
 * - **timer**: `wait { for: ["timer"], timeout }` ends the turn; no model
 *   request is made until the timeout passes, and the wake message says the
 *   timeout passed;
 * - **job_completed**: a background Job ends the wait — the Agent gets the
 *   Job's completion message as its one wake message (no second notice), reads
 *   the Job's log, and finishes;
 * - **human_message**: the Operator's message wakes the waiting Agent and is
 *   delivered exactly once, without any extra model request in between;
 * - **child_finished**: a multi-task orchestrator starts a Subagent with
 *   `wait: false`, waits for `child_finished`, and is woken with the child's
 *   outcome; the child's Checkpoint is integrated while it slept and the
 *   reviewer sees the outcome;
 * - **no Provider slot**: with the faux Provider capped at one concurrent
 *   request, another Session's requests go through while an Agent waits.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getJson, postJson, removeTestHome, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import {
  maxInFlight,
  readTrace,
  readTraceEvents,
  sessionOf,
  textOf,
  toolResults,
  traceSpans,
  transcriptOf,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";
import type { Session, TranscriptEntry } from "../src/schema.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Poll one Agent's record of a Session. */
async function agentOf(
  daemon: DaemonHandle,
  sessionId: string,
  slot: string,
): Promise<Session["agents"][number] | null> {
  const { status, body } = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
  if (status !== 200) return null;
  return sessionOf(body).agents.find((agent) => agent.slot === slot) ?? null;
}

/** Poll until an Agent of a Session is in one status. */
async function waitForAgentStatus(
  daemon: DaemonHandle,
  sessionId: string,
  slot: string,
  wanted: string,
  timeoutMs = 60_000,
): Promise<void> {
  await waitFor(
    `the ${slot} of ${sessionId} to be ${wanted}`,
    async () => ((await agentOf(daemon, sessionId, slot))?.status === wanted ? true : null),
    { timeoutMs, intervalMs: 40 },
  );
}

/** One request that a faux scripted run waits for, with its timestamp. */
function requestTimes(trace: string, slot: string): number[] {
  return readTraceEvents(trace)
    .filter((line) => line.kind === "request" && line.slot === slot)
    .map((line) => Date.parse(line.at));
}

const SUBMIT = (summary: string, report: string, artifacts: string[] = []): Record<string, unknown> => ({
  toolCalls: [{ name: "submit_result", arguments: { summary, report, artifacts } }],
});

const ACCEPT = (feedback: string): Record<string, unknown> => ({
  toolCalls: [{ name: "accept_result", arguments: { feedback, verification: ["read the transcript"] } }],
});

test("a timer wait makes no model request until the timeout passes, and the wake message says so", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-timer-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // 1: the wait, alone in its turn (a control tool).
        { toolCalls: [{ id: "w1", name: "wait", arguments: { for: ["timer"], timeout: 700 } }] },
        // 2: the answer to the wake message.
        { text: "The timer passed.", ...SUBMIT("waited for a timer", "Waited 700 ms, then submitted.") },
      ],
      reviewer: [ACCEPT("accepted")],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace } });
  t.after(() => daemon.stop());
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Wait for a timer, then submit.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const worker = await transcriptOf(daemon, session.id, "worker");
  // The wait's own tool result is recorded at once, and the turn ends there.
  const waitCall = worker.find((entry) => entry.role === "assistant") as TranscriptEntry;
  const waitResult = toolResults(worker, "wait")[0] as TranscriptEntry;
  assert.ok(waitResult !== undefined, "the wait tool result is in the transcript");
  assert.notEqual((waitResult.message as { isError?: boolean }).isError, true, "the wait call was accepted");
  assert.match(textOf(waitResult), /^Waiting until 700 ms to pass\./);
  const afterCall = worker[worker.indexOf(waitCall) + 1] as TranscriptEntry;
  assert.equal(afterCall.role, "toolResult", "the turn ends with the wait's own result");
  assert.equal(afterCall.seq, waitResult.seq);

  // The wake: one `wait-wake` message naming the timeout, and nothing else.
  const wakes = worker.filter((entry) => entry.purpose === "wait-wake");
  assert.equal(wakes.length, 1, "exactly one wake message");
  const wake = wakes[0] as TranscriptEntry;
  assert.equal(wake.source, "factory");
  assert.equal(wake.role, "user");
  assert.equal(typeof wake.waitWakeId, "string", "the wake message carries the wake it delivers");
  assert.match(textOf(wake), /^Your wait is over: 700 ms passed, the timeout you set\./);
  assert.equal(worker.filter((entry) => entry.purpose === "nudge").length, 0, "a wait is never nudged");
  assert.equal(worker.filter((entry) => entry.role === "assistant").length, 2, "two model turns: the wait and the answer");

  // Nothing was requested between the wait call and the timeout.
  const times = requestTimes(trace, "worker");
  assert.equal(times.length, 2, "one request that called wait, one after the wake");
  const gap = (times[1] as number) - Date.parse(waitResult.at);
  assert.ok(gap >= 650, `the next request came ${gap} ms after the wait call: it must wait out the 700 ms timeout`);
});

test("a background Job ends a wait: its completion message is the one wake message, and job_output reads the log", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-job-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // 1: start a Job that prints two lines and exits 3 after a second.
        {
          toolCalls: [
            {
              id: "b1",
              name: "bash",
              arguments: { command: "sh -c 'echo one; sleep 2; echo two; exit 3'", background: true },
            },
          ],
        },
        // 2: wait for it to finish — the Job is still running at this point.
        { toolCalls: [{ id: "w1", name: "wait", arguments: { for: ["job_completed"], timeout: 30_000 } }] },
        // 3: the answer to the completion message: read the Job's log.
        { toolCalls: [{ id: "o1", name: "job_output", arguments: { job_id: "job-1" } }] },
        // 4: submit.
        SUBMIT("waited for a background job", "Started a Job, waited for it and read its output."),
      ],
      reviewer: [ACCEPT("accepted")],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace } });
  t.after(() => daemon.stop());
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Start a slow command, wait for it, then submit.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  // The Agent is visibly waiting while the Job runs.
  await waitForAgentStatus(daemon, session.id, "worker", "waiting");
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const worker = await transcriptOf(daemon, session.id, "worker");
  // Exactly one message about the Job: the completion message, delivered as
  // the wake. No second notice follows it.
  const completions = worker.filter((entry) => entry.purpose === "job-completed");
  assert.equal(completions.length, 1, "one completion message and no duplicate");
  const notice = completions[0] as TranscriptEntry;
  assert.equal(notice.jobId, "job-1");
  assert.equal(typeof notice.waitWakeId, "string", "the completion message is the wait's wake message");
  assert.match(textOf(notice), /^Background job job-1 finished: status failed, exit code 3\./);
  assert.equal(worker.filter((entry) => entry.purpose === "wait-wake").length, 0, "no second wake message");
  // The ordering: wait call, its result, the completion message, the model's answer.
  const noticeIndex = worker.indexOf(notice);
  const before = worker[noticeIndex - 1] as TranscriptEntry;
  assert.equal(before.role, "toolResult");
  assert.equal((before.message as { toolName?: string }).toolName, "wait");
  const after = worker[noticeIndex + 1] as TranscriptEntry;
  assert.equal(after.role, "assistant");
  const answered = (after.message as { content?: Array<{ type?: string; name?: string }> }).content ?? [];
  assert.deepEqual(
    answered.filter((block) => block.type === "toolCall").map((block) => block.name),
    ["job_output"],
    "the model answered the completion message with job_output",
  );
  // The Job's log, read after the wake, in a Container that had to be started
  // again or was still there — either way the log is the Agent's scratch mount.
  const output = toolResults(worker, "job_output")[0] as TranscriptEntry;
  assert.match(textOf(output), /one/);
  assert.match(textOf(output), /two/);
  const { body } = await getJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/jobs`, daemon.token);
  const jobs = (body as { jobs: Array<{ id: string; status: string; exitCode: number | null; completionDelivered: boolean }> })
    .jobs;
  assert.equal(jobs[0]?.status, "failed");
  assert.equal(jobs[0]?.exitCode, 3);
  assert.equal(jobs[0]?.completionDelivered, true);
  // The waits of a Session that is over are gone.
  assert.equal(worker.filter((entry) => entry.purpose === "nudge").length, 0);
});

test("a human message wakes a waiting Agent and is delivered exactly once", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-human-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ id: "w1", name: "wait", arguments: { for: ["human_message"] } }] },
        { text: "The Operator wrote.", ...SUBMIT("woke on a message", "Woke on the Operator's message.") },
      ],
      reviewer: [ACCEPT("accepted")],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace } });
  t.after(() => daemon.stop());
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Wait until the Operator sends a message.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  await waitForAgentStatus(daemon, session.id, "worker", "waiting");
  // Waiting costs no request: nothing has been asked since the wait call.
  const before = requestTimes(trace, "worker");
  assert.equal(before.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(requestTimes(trace, "worker"), before, "a waiting Agent makes no model request");

  const sent = await postJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/messages`, daemon.token, {
    text: "Please include the word banana in your report.",
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const worker = await transcriptOf(daemon, session.id, "worker");
  const humans = worker.filter((entry) => entry.purpose === "human");
  assert.equal(humans.length, 1, "the human message was delivered exactly once");
  const human = humans[0] as TranscriptEntry;
  assert.equal(human.source, "operator");
  assert.equal(typeof human.humanMessageId, "string");
  assert.match(textOf(human), /banana/);
  assert.equal(worker.filter((entry) => entry.purpose === "wait-wake").length, 0, "the message is the wake");
  assert.equal(worker.filter((entry) => entry.purpose === "nudge").length, 0);
  const times = requestTimes(trace, "worker");
  assert.equal(times.length, 2, "one request that waited, one that answered the message");
  assert.ok(
    (times[1] as number) >= Date.parse(human.at),
    "the answering request came after the message was in the transcript",
  );
});

test("a Subagent started in the background wakes a waiting orchestrator with its outcome, integrated while it waited", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-child-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      orchestrator: [
        // 1: start the child in the background.
        {
          toolCalls: [
            { id: "p1", name: "propose_subagent", arguments: { subagents: [{ workflow: "one-shot", brief: "write notes.txt" }], wait: false } },
          ],
        },
        // 2: wait for it to finish instead of burning tokens.
        { toolCalls: [{ id: "w1", name: "wait", arguments: { for: ["child_finished"], timeout: 120_000 } }] },
        // 3: the child is over: read what it integrated into the Sandbox.
        { toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "notes.txt" } }] },
        // 4: submit.
        SUBMIT("delegated and waited", "The child wrote notes.txt; the orchestrator waited for it and verified it."),
      ],
      "sa-1.worker": [
        { toolCalls: [{ id: "f1", name: "write_file", arguments: { path: "notes.txt", content: "written by the child\n" } }] },
        SUBMIT("wrote notes.txt", "Wrote notes.txt in /sandbox.", ["notes.txt"]),
      ],
      "sa-1.reviewer": [
        { toolCalls: [{ id: "cr1", name: "read_file", arguments: { path: "notes.txt" } }] },
        ACCEPT("the child's notes.txt is right"),
      ],
      reviewer: [ACCEPT("accepted")],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Have a Subagent write notes.txt, wait for it, and report.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const finished = await waitFor(
    "the multi-task Session to reach a terminal status",
    async () => {
      const { status, body } = await getJson(`${daemon.url}/api/sessions/${session.id}`, daemon.token);
      if (status !== 200) return null;
      const current = sessionOf(body);
      return current.status === "completed" || current.status === "failed" ? current : null;
    },
    { timeoutMs: 180_000 },
  );
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  // The tree: one Subagent, completed, its Checkpoint integrated.
  assert.equal(finished.subagents.length, 1);
  const child = finished.subagents[0];
  assert.equal(child?.id, "sa-1");
  assert.equal(child?.status, "completed");
  assert.equal(child?.integration, "applied");
  assert.equal(child?.verdict, "the child's notes.txt is right");
  assert.equal(child?.checkpoints.length, 1, "the child froze a Checkpoint");

  const orchestrator = await transcriptOf(daemon, session.id, "orchestrator");
  // The spawn opening names the background Subagent and how to wait for it.
  const spawned = orchestrator.filter((entry) => entry.purpose === "subagent-spawned");
  assert.equal(spawned.length, 1, "the orchestrator was told its Subagent runs in the background");
  const spawnedText = textOf(spawned[0] as TranscriptEntry);
  assert.match(spawnedText, /## Subagent sa-1 is running in the background/);
  assert.match(spawnedText, /\["child_finished"\]/);
  assert.equal(
    orchestrator.filter((entry) => entry.purpose === "subagent-result").length,
    0,
    "nothing was handed back synchronously",
  );
  // The wake: one message with the child's outcome.
  const wakes = orchestrator.filter((entry) => entry.purpose === "wait-wake");
  assert.equal(wakes.length, 1, "exactly one wake message for the child");
  const wake = wakes[0] as TranscriptEntry;
  assert.equal(typeof wake.waitWakeId, "string");
  const wakeText = textOf(wake);
  assert.match(wakeText, /^## Subagent sa-1 finished \(completed\)/);
  assert.match(wakeText, /Report:\nWrote notes\.txt in \/sandbox\./);
  assert.match(wakeText, /Verdict of its reviewer: the child's notes\.txt is right/);
  assert.match(wakeText, /Integration: applied/);
  assert.equal(orchestrator.filter((entry) => entry.purpose === "nudge").length, 0);
  // The orchestrator read the child's file after the wake: the Checkpoint was
  // integrated while it waited, and its read-only view saw it.
  const read = toolResults(orchestrator, "read_file")[0] as TranscriptEntry;
  assert.ok(read !== undefined, "the orchestrator read the child's file");
  assert.match(textOf(read), /written by the child/);
  assert.ok(read.seq > wake.seq, "it read the file after the wake, not before");
  // The reviewer saw the Subagent's outcome in its opening, as the recorded
  // report and verdict of every Subagent of the run.
  const reviewer = await transcriptOf(daemon, session.id, "reviewer");
  const reviewOpening = reviewer.find((entry) => entry.purpose === "review") as TranscriptEntry;
  assert.ok(reviewOpening !== undefined);
  assert.match(textOf(reviewOpening), /sa-1 \(one-shot, depth 1\): completed/);
  assert.match(textOf(reviewOpening), /the child's notes\.txt is right/);
});

test("no Provider slot is held while an Agent waits: with concurrency 1 another Session's requests go through", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-slot-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = path.join(dir, "faux-script.json");
  // Two Sessions, two scripts: the faux turns are read when an Agent is opened,
  // so rewriting the script file between the launches gives Session B its own.
  const scriptA = {
    agents: {
      worker: [
        { toolCalls: [{ id: "w1", name: "wait", arguments: { for: ["human_message"] } }] },
        { text: "A woke.", ...SUBMIT("a finished", "Session A woke on the Operator's message.") },
      ],
      reviewer: [ACCEPT("a accepted")],
    },
  };
  const scriptB = {
    agents: {
      worker: [
        { toolCalls: [{ id: "b1", name: "bash", arguments: { command: "echo one" } }] },
        { text: "B's second turn.", toolCalls: [{ id: "b2", name: "bash", arguments: { command: "echo two" } }] },
        { text: "B's third turn.", ...SUBMIT("b finished", "Session B made its requests while A waited.") },
      ],
      reviewer: [ACCEPT("b accepted")],
    },
  };
  fs.writeFileSync(scriptFile, JSON.stringify(scriptA));
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace } });
  t.after(() => daemon.stop());
  // One request at a time on the faux Provider.
  const limits = await fetch(`${daemon.url}/api/providers/faux/limits`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${daemon.token}` },
    body: JSON.stringify({ concurrency: 1 }),
  });
  assert.equal(limits.status, 200, `limits: ${await limits.clone().text()}`);

  // A: waits for a human message. It holds no Provider slot while it waits.
  const aLaunch = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Session A: wait for a message.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(aLaunch.status, 201, JSON.stringify(aLaunch.body));
  const a = sessionOf(aLaunch.body);
  await waitForAgentStatus(daemon, a.id, "worker", "waiting");
  const workers = (): number => readTrace(trace).filter((line) => line.slot === "worker").length;
  assert.equal(workers(), 1, "A made one request: the one that called wait");

  // B: one request at a time, three requests, and it finishes while A waits.
  fs.writeFileSync(scriptFile, JSON.stringify(scriptB));
  const bLaunch = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Session B: run while A waits.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(bLaunch.status, 201, JSON.stringify(bLaunch.body));
  const b = sessionOf(bLaunch.body);
  const bFinished = await waitForStatus(daemon, b.id, ["completed", "failed", "aborted"]);
  assert.equal(bFinished.status, "completed", `Session B failed: ${bFinished.error ?? ""}`);
  assert.equal(await agentOf(daemon, a.id, "worker").then((agent) => agent?.status), "waiting", "A is still waiting");
  assert.equal(workers(), 4, "B's three requests went through while A waited, and A made none");

  // The Provider never had more than one request in flight: A's wait did not
  // hold the slot B's three requests used one after the other.
  assert.equal(maxInFlight(traceSpans(trace)), 1, "no more than one request in flight at a time");

  // A wakes on the Operator's message and finishes; its wake request takes the
  // slot as soon as it is free.
  const sent = await postJson(`${daemon.url}/api/sessions/${a.id}/agents/worker/messages`, daemon.token, {
    text: "A, you may go on.",
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const aEnded = await waitForStatus(daemon, a.id, ["completed", "failed", "aborted"]);
  assert.equal(aEnded.status, "completed", `Session A failed: ${aEnded.error ?? ""}`);
  assert.equal(workers(), 5, "A's answering request was the fifth");
  const worker = await transcriptOf(daemon, a.id, "worker");
  assert.equal(worker.filter((entry) => entry.purpose === "human").length, 1, "delivered exactly once");
});

test("a timer wait survives a SIGKILL: the restarted daemon wakes it from the absolute deadline, and delivers one wake", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-kill-");
  const home = path.join(dir, "home");
  const trace = path.join(dir, "trace.jsonl");
  // Five seconds: the deadline passes while the daemon is down, so a timer
  // re-armed from the remaining time (or from the timeout again) would be
  // visibly late, and the wake has to come from the deadline itself.
  const timeoutMs = 5_000;
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ id: "w1", name: "wait", arguments: { for: ["timer"], timeout: timeoutMs } }] },
        { text: "Woke after the restart.", ...SUBMIT("waited across a crash", "Waited out a timeout across a SIGKILL.") },
      ],
      reviewer: [ACCEPT("accepted")],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace };
  let daemon: DaemonHandle | null = null;
  t.after(async () => {
    await daemon?.stop();
    removeTestHome(home);
  });
  daemon = await startDaemonProcess({ home, env });
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Wait for a timer and survive a crash.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  await waitForAgentStatus(daemon, session.id, "worker", "waiting");
  const before = await transcriptOf(daemon, session.id, "worker");
  const waitResult = toolResults(before, "wait")[0] as TranscriptEntry;
  assert.ok(waitResult !== undefined);
  const waitedAt = Date.parse(waitResult.at);

  // The daemon is killed while the Agent waits. Its deadline passes while
  // nothing is running.
  await daemon.crash();
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, waitedAt + timeoutMs + 500 - Date.now())));

  daemon = await startDaemonProcess({ home, env });
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  const worker = await transcriptOf(daemon, session.id, "worker");
  const wakes = worker.filter((entry) => entry.purpose === "wait-wake");
  assert.equal(wakes.length, 1, "the timer wake was delivered exactly once");
  const wake = wakes[0] as TranscriptEntry;
  assert.match(textOf(wake), new RegExp(`^Your wait is over: ${timeoutMs} ms passed, the timeout you set\\.`));
  const elapsed = Date.parse(wake.at) - waitedAt;
  assert.ok(elapsed >= timeoutMs, `the wake came ${elapsed} ms after the wait: it must not come before the deadline`);
  assert.ok(
    elapsed < timeoutMs + 3_500,
    `the wake came ${elapsed} ms after the wait: it came from the deadline the wait registered, not from a timer ` +
      "restarted with the whole timeout after the restart",
  );
  assert.equal(worker.filter((entry) => entry.purpose === "nudge").length, 0);
  assert.equal(
    readTrace(trace).filter((line) => line.slot === "worker").length,
    2,
    "one request that waited and one after the wake, across the restart",
  );
});
