/**
 * Recovery of the planned one-shot Workflow (ticket 19): a restart in the
 * middle of every phase of the Plan must land the Session back in the same
 * state, with the Plan rebuilt identically and no repeated turn, Checkpoint or
 * amendment.
 *
 * The first four tests drive a real `Factory` in this process with a fake
 * ContainerRuntime: the scripted faux turns only call control tools, so no
 * Container starts, while the Sandbox store, SQLite, the transcripts, the
 * Agent definitions and the Workflow engine are the real ones. Each one stops
 * the Factory in the middle of a phase (`close()`), starts a new Factory on the
 * same data directory and lets `recover()` replay the engine:
 *
 * 1. while the worker is collecting the Plan in chunks (between two
 *    `add_plan_tasks` calls);
 * 2. while the reviewer is reviewing the Plan;
 * 3. while the worker is on a task (its `complete_task` turn in flight);
 * 4. with a Plan amendment waiting for the reviewer's decision.
 *
 * The fifth test is the harsh version: a real daemon, killed with SIGKILL
 * mid-plan, started again on the same data directory.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import type { Plan, TranscriptEntry } from "../src/schema.ts";
import { Factory } from "../src/sessions/manager.ts";
import { FAUX_SCRIPT_ENV } from "../src/models/faux.ts";
import { postJson, removeTestHome, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { sandboxStack } from "./helpers/sandbox.ts";
import { sessionOf, waitForStatus, writeScript } from "./helpers/session.ts";

/** A Container runtime that never starts a Container: the turns only call control tools. */
const fakeRuntime: ContainerRuntime = {
  name: "fake",
  ensureEnvironment: async () => ({ tag: "localhost/pat-a-mat/env:fake", hash: "fake", built: true }),
  buildImage: async (request) => ({
    tag: request.tag,
    hash: request.hash,
    built: true,
    imageId: "sha256:fake",
    log: "fake build\n",
  }),
  imageExists: async () => true,
  create: () => {
    throw new Error("the planned one-shot turns only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

const T1 = {
  id: "t1",
  title: "Write notes.txt",
  description: "Create /sandbox/notes.txt with a first line.",
  acceptanceCriteria: ["notes.txt exists in /sandbox"],
};
const T2 = {
  id: "t2",
  title: "Extend notes.txt",
  description: "Append a second line to notes.txt.",
  acceptanceCriteria: ["notes.txt has a second line"],
};
const T3 = {
  id: "t3",
  title: "Check the notes",
  description: "Read notes.txt back and check both lines.",
  acceptanceCriteria: ["the file has two lines"],
};

/** An `add` operation of a Plan amendment for one of the tasks above. */
function addOperation(task: { id: string; title: string; description: string; acceptanceCriteria: string[] }): {
  op: "add";
  taskId: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
} {
  return {
    op: "add",
    taskId: task.id,
    title: task.title,
    description: task.description,
    acceptanceCriteria: task.acceptanceCriteria,
  };
}

/** The Checkpoint ids the Workflow's log lines say were frozen, in order. */
function frozenCheckpoints(logs: readonly string[]): string[] {
  const ids: string[] = [];
  for (const line of logs) {
    const match = /froze Checkpoint (L\d+)/.exec(line);
    if (match !== null) ids.push(match[1] as string);
  }
  return ids;
}

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The transcript entries of one Slot, read from the Session's directory. */
function transcriptEntries(home: string, sessionId: string, slot: string): TranscriptEntry[] {
  const file = path.join(home, "sessions", sessionId, "agents", slot, "transcript.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as TranscriptEntry);
}

/** How many times a control tool was accepted (a non-error tool result) in one Slot's transcript. */
function acceptedCalls(home: string, sessionId: string, slot: string, tool: string): number {
  return transcriptEntries(home, sessionId, slot).filter((entry) => {
    const message = entry.message as { toolName?: string; isError?: boolean };
    return entry.role === "toolResult" && message.toolName === tool && message.isError !== true;
  }).length;
}

/** The Session's stored Plan. */
function storedPlan(store: FactoryStore, sessionId: string): Plan | null {
  return store.getSession(sessionId)?.plan ?? null;
}

/** A fresh in-process Factory on one data directory. */
function factoryOn(home: string, env: NodeJS.ProcessEnv, store: FactoryStore, logs: string[]): Factory {
  return new Factory({
    home,
    store,
    env,
    containers: fakeRuntime,
    log: (line) => logs.push(line),
  });
}

/** Wait for a Session to reach a state the test wants to crash in. */
async function waitForState(
  what: string,
  store: FactoryStore,
  sessionId: string,
  ready: (row: { status: string; plan: Plan | null; error: string | null }) => boolean,
  logs: string[],
): Promise<void> {
  await waitFor(
    what,
    async () => {
      const row = store.getSession(sessionId);
      if (row === null) return null;
      if (row.status === "failed") throw new Error(`the Session failed: ${row.error ?? "(no error)"}\n${logs.join("\n")}`);
      return ready(row) ? true : null;
    },
    { timeoutMs: 60_000, intervalMs: 10 },
  );
}

/** Wait for a Session to complete (and report a failure with the log). */
async function waitForCompletion(
  store: FactoryStore,
  sessionId: string,
  logs: string[],
): Promise<{ status: string; plan: Plan | null; error: string | null }> {
  const row = await waitFor(
    "the recovered Session to complete",
    async () => {
      const current = store.getSession(sessionId);
      if (current === null) return null;
      if (current.status === "failed") {
        throw new Error(`the recovered Session failed: ${current.error ?? "(no error)"}\n${logs.join("\n")}`);
      }
      return current.status === "completed" ? current : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  return { status: row.status, plan: row.plan, error: row.error };
}

test("a restart while the worker is collecting Plan chunks rebuilds the same Plan and completes", async (t) => {
  const dir = tempDir(t, "pat-a-mat-planned-chunks-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "Two tasks." } }] },
        { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T1] } }] },
        // The turn in flight when the Factory stops, and the same turn again
        // for the restarted Agent (whichever of the two it is on).
        { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T2] } }], delayMs: 1500 },
        { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T2] } }] },
        { toolCalls: [{ name: "submit_plan", arguments: {} }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t1", summary: "s1", report: "r1" } }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t2", summary: "s2", report: "r2" } }] },
      ],
      reviewer: [
        { toolCalls: [{ name: "approve_plan", arguments: { feedback: "clear" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "ok" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t2", feedback: "ok" } }] },
      ],
    },
  });
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile };
  const logs: string[] = [];
  const first = factoryOn(home, env, store, logs);
  const launched = await first.launch({
    prompt: "write and extend notes.txt",
    model: "faux/m1",
    workflow: "planned-one-shot",
    autoApproveFinal: true,
  });
  assert.equal(launched.workflow, "planned-one-shot");
  assert.equal(launched.status, "worker_planning");
  assert.equal(launched.plan, null, "no Plan before the worker's first begin_plan");

  // The first chunk is in: the Plan is stored with one task, and the worker is
  // collecting the second chunk when the Factory stops.
  await waitForState("the Plan's first chunk", store, launched.id, (row) => row.plan?.tasks.length === 1, logs);
  const before = storedPlan(store, launched.id);
  assert.equal(before?.status, "draft");
  assert.deepEqual(before?.tasks.map((task) => task.id), ["t1"]);
  await first.close();
  assert.equal(store.getSession(launched.id)?.status, "worker_planning", "a stopped Factory leaves the phase as it was");
  assert.deepEqual(storedPlan(store, launched.id), before, "the Plan survived the stop as it was");
  assert.deepEqual(frozenCheckpoints(logs), [], "no Checkpoint was frozen yet");

  // A new Factory on the same data directory recovers the Session.
  const second = factoryOn(home, env, store, logs);
  t.after(async () => {
    await second.close();
    store.close();
    removeTestHome(home);
  });
  await second.recover();
  const finished = await waitForCompletion(store, launched.id, logs);
  assert.equal(finished.error, null);
  assert.deepEqual(finished.plan?.tasks.map((task) => `${task.id}:${task.status}`), ["t1:done", "t2:done"]);
  assert.equal(finished.plan?.version, 1);

  // Nothing was repeated: one begin_plan, two add_plan_tasks (the chunk that
  // was in flight when the Factory stopped is not doubled), one submit_plan,
  // one completion per task, and one Checkpoint per completion.
  assert.equal(acceptedCalls(home, launched.id, "worker", "begin_plan"), 1);
  assert.equal(acceptedCalls(home, launched.id, "worker", "add_plan_tasks"), 2);
  assert.equal(acceptedCalls(home, launched.id, "worker", "submit_plan"), 1);
  assert.equal(acceptedCalls(home, launched.id, "worker", "complete_task"), 2);
  assert.equal(acceptedCalls(home, launched.id, "reviewer", "approve_plan"), 1);
  assert.equal(acceptedCalls(home, launched.id, "reviewer", "approve_task"), 2);
  assert.equal(new Set(frozenCheckpoints(logs)).size, 2, "one Checkpoint per completed task, none doubled");
  assert.equal(sandboxStack(home, launched.id).length, 1, "the completed Session's stack is one flattened Layer");
  // The plan phase was answered from the transcript: the replay says so.
  assert.ok(
    logs.some((line) => line.includes("had already called begin_plan in round 1")),
    `the replay fast-forwarded the finished phases:\n${logs.join("\n")}`,
  );
});

test("a restart while the reviewer is reviewing the Plan completes with the Plan approved once", async (t) => {
  const dir = tempDir(t, "pat-a-mat-planned-planreview-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "Two tasks." } }] },
        { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T1, T2] } }] },
        { toolCalls: [{ name: "submit_plan", arguments: {} }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t1", summary: "s1", report: "r1" } }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t2", summary: "s2", report: "r2" } }] },
      ],
      reviewer: [
        // The verdict in flight when the Factory stops, and the same verdict
        // again for the restarted Agent.
        { toolCalls: [{ name: "approve_plan", arguments: { feedback: "clear" } }], delayMs: 1500 },
        { toolCalls: [{ name: "approve_plan", arguments: { feedback: "clear" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "ok" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t2", feedback: "ok" } }] },
      ],
    },
  });
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile };
  const logs: string[] = [];
  const first = factoryOn(home, env, store, logs);
  const launched = await first.launch({
    prompt: "write and extend notes.txt",
    model: "faux/m1",
    workflow: "planned-one-shot",
    autoApproveFinal: true,
  });
  await waitForState(
    "the reviewer's Plan review",
    store,
    launched.id,
    (row) => row.status === "reviewer_plan_review" && row.plan?.status === "in_review",
    logs,
  );
  const before = storedPlan(store, launched.id);
  assert.deepEqual(before?.tasks.map((task) => `${task.id}:${task.status}`), ["t1:pending", "t2:pending"]);
  const workerEntries = transcriptEntries(home, launched.id, "worker").length;
  await first.close();
  assert.deepEqual(storedPlan(store, launched.id), before, "the Plan is unchanged by the stop");

  const second = factoryOn(home, env, store, logs);
  t.after(async () => {
    await second.close();
    store.close();
    removeTestHome(home);
  });
  await second.recover();
  const finished = await waitForCompletion(store, launched.id, logs);
  assert.equal(finished.error, null);
  assert.equal(finished.plan?.status, "approved");
  assert.deepEqual(finished.plan?.tasks.map((task) => `${task.id}:${task.status}`), ["t1:done", "t2:done"]);
  assert.equal(acceptedCalls(home, launched.id, "worker", "submit_plan"), 1);
  assert.equal(acceptedCalls(home, launched.id, "reviewer", "approve_plan"), 1);
  assert.equal(new Set(frozenCheckpoints(logs)).size, 2, "one Checkpoint per task, none doubled");
  // The worker's Plan phase was not re-run: its transcript only grew with the
  // two task completions after the restart.
  const workerAfter = transcriptEntries(home, launched.id, "worker");
  assert.ok(workerAfter.length > workerEntries);
  assert.equal(workerAfter.filter((entry) => entry.purpose === "plan").length, 3, "three Plan openings, no more");
});

test("a restart mid-task resumes the same task with the Plan as it was and one Checkpoint", async (t) => {
  const dir = tempDir(t, "pat-a-mat-planned-midtask-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "Two tasks." } }] },
        { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T1, T2] } }] },
        { toolCalls: [{ name: "submit_plan", arguments: {} }] },
        // The completion in flight when the Factory stops, and the same
        // completion again for the restarted Agent.
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t1", summary: "s1", report: "r1" } }], delayMs: 1500 },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t1", summary: "s1", report: "r1" } }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t2", summary: "s2", report: "r2" } }] },
      ],
      reviewer: [
        { toolCalls: [{ name: "approve_plan", arguments: { feedback: "clear" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "ok" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t2", feedback: "ok" } }] },
      ],
    },
  });
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile };
  const logs: string[] = [];
  const first = factoryOn(home, env, store, logs);
  const launched = await first.launch({
    prompt: "write and extend notes.txt",
    model: "faux/m1",
    workflow: "planned-one-shot",
    autoApproveFinal: true,
  });
  await waitForState(
    "the worker on task t1",
    store,
    launched.id,
    (row) => row.status === "worker_task" && row.plan?.tasks[0]?.status === "in_progress",
    logs,
  );
  const before = storedPlan(store, launched.id);
  assert.equal(before?.status, "approved");
  assert.deepEqual(before?.tasks.map((task) => `${task.id}:${task.status}`), ["t1:in_progress", "t2:pending"]);
  await first.close();
  assert.deepEqual(storedPlan(store, launched.id), before, "the task the worker was on is still in progress");
  assert.deepEqual(frozenCheckpoints(logs), [], "the completion in flight froze nothing");

  const second = factoryOn(home, env, store, logs);
  t.after(async () => {
    await second.close();
    store.close();
    removeTestHome(home);
  });
  await second.recover();
  const finished = await waitForCompletion(store, launched.id, logs);
  assert.equal(finished.error, null);
  assert.deepEqual(finished.plan?.tasks.map((task) => `${task.id}:${task.status}`), ["t1:done", "t2:done"]);
  assert.equal(acceptedCalls(home, launched.id, "worker", "complete_task"), 2, "each task was completed once");
  assert.equal(acceptedCalls(home, launched.id, "reviewer", "approve_task"), 2);
  assert.equal(new Set(frozenCheckpoints(logs)).size, 2, "one Checkpoint per completion, none doubled");
});

test("a restart with a Plan amendment waiting for the reviewer applies it exactly once", async (t) => {
  const dir = tempDir(t, "pat-a-mat-planned-amendment-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "Two tasks." } }] },
        { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T1, T2] } }] },
        { toolCalls: [{ name: "submit_plan", arguments: {} }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t1", summary: "s1", report: "r1" } }] },
        {
          toolCalls: [
            {
              name: "propose_plan_amendment",
              arguments: {
                reason: "the notes need a check",
                operations: [addOperation(T3)],
              },
            },
          ],
        },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t2", summary: "s2", report: "r2" } }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t3", summary: "s3", report: "r3" } }] },
      ],
      reviewer: [
        { toolCalls: [{ name: "approve_plan", arguments: { feedback: "clear" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "ok" } }] },
        // The verdict in flight when the Factory stops, and the same verdict
        // again for the restarted Agent.
        { toolCalls: [{ name: "approve_amendment", arguments: { note: "good idea" } }], delayMs: 1500 },
        { toolCalls: [{ name: "approve_amendment", arguments: { note: "good idea" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t2", feedback: "ok" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t3", feedback: "ok" } }] },
      ],
    },
  });
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile };
  const logs: string[] = [];
  const first = factoryOn(home, env, store, logs);
  const launched = await first.launch({
    prompt: "write and extend notes.txt",
    model: "faux/m1",
    workflow: "planned-one-shot",
    autoApproveFinal: true,
  });
  await waitForState(
    "the reviewer's amendment review",
    store,
    launched.id,
    (row) => row.status === "reviewer_amendment_review",
    logs,
  );
  const before = storedPlan(store, launched.id);
  assert.equal(before?.version, 1, "a proposed amendment does not change the Plan until it is approved");
  assert.deepEqual(before?.tasks.map((task) => task.id), ["t1", "t2"]);
  await first.close();
  assert.deepEqual(storedPlan(store, launched.id), before, "the Plan is unchanged by the stop");

  const second = factoryOn(home, env, store, logs);
  t.after(async () => {
    await second.close();
    store.close();
    removeTestHome(home);
  });
  await second.recover();
  const finished = await waitForCompletion(store, launched.id, logs);
  assert.equal(finished.error, null);
  assert.equal(finished.plan?.version, 2, "the amendment was applied once, not twice");
  assert.deepEqual(finished.plan?.tasks.map((task) => `${task.id}:${task.status}`), ["t1:done", "t2:done", "t3:done"]);
  assert.equal(acceptedCalls(home, launched.id, "reviewer", "approve_amendment"), 1);
  assert.equal(acceptedCalls(home, launched.id, "worker", "complete_task"), 3);
  assert.equal(new Set(frozenCheckpoints(logs)).size, 3, "one Checkpoint per completion, none doubled");
});

test("a real daemon killed with SIGKILL mid-Plan resumes the planned Session and completes it", async (t) => {
  const dir = tempDir(t, "pat-a-mat-planned-crash-");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-planned-crash-home-"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "Two tasks." } }] },
        // The chunk in flight when the daemon is killed, and the same chunk
        // again for the restarted Agent.
        { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T1, T2] } }], delayMs: 1500 },
        { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T1, T2] } }] },
        { toolCalls: [{ name: "submit_plan", arguments: {} }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t1", summary: "s1", report: "r1" } }] },
        { toolCalls: [{ name: "complete_task", arguments: { taskId: "t2", summary: "s2", report: "r2" } }] },
      ],
      reviewer: [
        { toolCalls: [{ name: "approve_plan", arguments: { feedback: "clear" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "ok" } }] },
        { toolCalls: [{ name: "approve_task", arguments: { taskId: "t2", feedback: "ok" } }] },
      ],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile };
  let daemon: DaemonHandle | null = null;
  t.after(async () => {
    await daemon?.stop();
    removeTestHome(home);
  });
  daemon = await startDaemonProcess({ home, env });

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "write and extend notes.txt",
    model: "faux/m1",
    workflow: "planned-one-shot",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.equal(session.workflow, "planned-one-shot");
  assert.equal(session.plan, null);

  // The worker has begun the Plan: the Plan is on the Session record, and the
  // second chunk is in flight when the daemon is killed.
  const live = daemon;
  const begun = await waitFor(
    "the Plan to be begun",
    async () => {
      const response = await fetch(`${live.url}/api/sessions/${session.id}`, {
        headers: { Authorization: `Bearer ${live.token}` },
      });
      const body = (await response.json()) as { plan: Plan | null; status: string };
      return body.plan !== null ? body : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );
  assert.equal(begun.plan?.status, "draft");
  assert.deepEqual(begun.plan?.tasks, [], "the tasks chunk is still in flight when the daemon dies");
  await live.crash();

  // A fresh daemon on the same data directory picks the Session up.
  const restarted = await startDaemonProcess({ home, env });
  daemon = restarted;
  const finished = await waitForStatus(restarted, session.id, ["completed", "failed"], 120_000);
  assert.equal(finished.status, "completed", `the recovered Session failed: ${finished.error ?? ""}`);
  assert.equal(finished.plan?.status, "approved");
  assert.deepEqual(finished.plan?.tasks.map((task) => `${task.id}:${task.status}`), ["t1:done", "t2:done"]);
  assert.equal(finished.plan?.version, 1);
  assert.equal(acceptedCalls(home, session.id, "worker", "begin_plan"), 1);
  assert.equal(acceptedCalls(home, session.id, "worker", "add_plan_tasks"), 1, "the chunk in flight was not doubled");
  assert.equal(acceptedCalls(home, session.id, "worker", "submit_plan"), 1);
  assert.equal(acceptedCalls(home, session.id, "worker", "complete_task"), 2);
  assert.equal(sandboxStack(home, session.id).length, 1, "the completed Session's stack is one flattened Layer");
  // The trace shows the crashed request and the one that answered it, and the
  // transcript is gapless after the crash.
  const worker = transcriptEntries(home, session.id, "worker");
  assert.deepEqual(
    worker.map((entry) => entry.seq),
    worker.map((_entry, index) => index + 1),
    "the worker's transcript has no gaps after the crash",
  );
  assert.ok(worker.some((entry) => entry.purpose === "plan"));
  // No Container was ever needed: the turns only called control tools.
  assert.equal(fs.existsSync(path.join(home, "sessions", session.id, "sandbox", "store.json")), true);
});
