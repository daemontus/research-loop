/**
 * Seam 1: a Container while its Agent waits (ticket 25) — a real daemon and
 * real rootless Podman Containers.
 *
 * Two rules, one direction each:
 *
 * - an Agent that waits with **no live Job** is idle for the Container's sake:
 *   its Container is stopped after the idle grace period, and the next tool
 *   call after the wake starts it again from the same spec, with the same
 *   mounts — the files written before the wait are still there;
 * - an Agent that waits with a **live Job** keeps its Container: the Job's
 *   process lives in it, so the grace period never stops it while the Job runs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { containerName } from "../src/container/podman.ts";
import {
  getJson,
  postJson,
  putJson,
  removeTestHome,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { containerId, containersWithLabel, containerMountsOf, type ContainerMount } from "./helpers/podman.ts";
import { sessionOf, textOf, toolResults, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";
import type { Session, TranscriptEntry } from "../src/schema.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function agentOf(daemon: DaemonHandle, sessionId: string, slot: string): Promise<Session["agents"][number] | null> {
  const { status, body } = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
  if (status !== 200) return null;
  return sessionOf(body).agents.find((agent) => agent.slot === slot) ?? null;
}

async function waitForAgent(
  daemon: DaemonHandle,
  sessionId: string,
  slot: string,
  label: string,
  condition: (agent: Session["agents"][number]) => boolean,
  timeoutMs = 120_000,
): Promise<void> {
  await waitFor(
    `the ${slot} of ${sessionId} to be ${label}`,
    async () => {
      const agent = await agentOf(daemon, sessionId, slot);
      return agent !== null && condition(agent) ? true : null;
    },
    { timeoutMs, intervalMs: 40 },
  );
}

/** Set the idle grace period through the API (seconds). */
async function setIdleGrace(daemon: DaemonHandle, seconds: number): Promise<void> {
  const response = await putJson(`${daemon.url}/api/settings`, daemon.token, { idleGraceSeconds: seconds });
  assert.equal(response.status, 200, `settings: ${JSON.stringify(response.body)}`);
}

const SUBMIT = (summary: string, report: string): Record<string, unknown> => ({
  toolCalls: [{ name: "submit_result", arguments: { summary, report, artifacts: [] } }],
});

test("a waiting Agent's Container stops after the idle grace and starts again on wake, with its files", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-container-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // 1: write a file in the Sandbox (this is what starts the Container).
        {
          toolCalls: [
            { id: "f1", name: "write_file", arguments: { path: "notes.txt", content: "kept while waiting\n" } },
          ],
        },
        // 2: wait for the Operator: nothing to run, so the grace period starts.
        { toolCalls: [{ id: "w1", name: "wait", arguments: { for: ["human_message"] } }] },
        // 3: after the wake the Container has to be started again for this call.
        { toolCalls: [{ id: "r1", name: "bash", arguments: { command: "cat notes.txt" } }] },
        // 4: submit. The slow answer keeps the restarted Container up for a
        // moment after the read, which is when the test reads its mounts by
        // the id it captured (R3: the submit's Checkpoint freeze removes the
        // worker's Container, so the mounts must be read while it is up).
        {
          ...SUBMIT("waited in a stopped Container", "Wrote notes.txt, waited, and read it back after the wake."),
          delayMs: 2_500,
        },
      ],
      reviewer: [
        {
          toolCalls: [{ id: "a1", name: "accept_result", arguments: { feedback: "accepted", verification: ["read the transcript"] } }],
        },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  // A long grace first: the Container is certainly still up while the test
  // captures its id and mounts. The grace is shortened once they are read
  // (R3: with the short grace the race was between `podman inspect` and the
  // idle stop, which can remove the Container before the inspect runs).
  await setIdleGrace(daemon, 30);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Write notes.txt, wait for the Operator, then read it back.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const label = `pat-a-mat.session=${session.id}`;
  const container = containerName(session.id, "worker");

  // The Container is up for the write, and the Agent is waiting for a message.
  // The status and the Container state are one condition: the mounts are only
  // read while the Agent summary still says the Container is running.
  await waitForAgent(
    daemon,
    session.id,
    "worker",
    "waiting with its Container up",
    (agent) => agent.status === "waiting" && agent.container === "running",
  );
  const runningId = await containerId(container);
  assert.notEqual(runningId, null, "the worker's Container is up when the wait starts");
  // By the id captured while it was running, not by name: the Container is
  // what may disappear next.
  const mountsBefore: ContainerMount[] = await containerMountsOf(runningId as string);
  assert.ok(mountsBefore.length > 0, "the Container has mounts");
  assert.equal(
    (await containersWithLabel(label)).length,
    1,
    "one Container for the waiting Agent, before the grace runs out",
  );

  // Now let the grace run out with no Job alive: the Container is **removed**.
  await setIdleGrace(daemon, 1.5);
  await waitForAgent(
    daemon,
    session.id,
    "worker",
    "waiting with its Container stopped",
    (agent) => agent.status === "waiting" && agent.container === "stopped",
  );
  await waitFor(
    "the stopped Container to be gone from podman",
    async () => ((await containersWithLabel(label)).length === 0 && (await containerId(container)) === null ? true : null),
    { timeoutMs: 120_000, intervalMs: 100 },
  );
  assert.equal((await agentOf(daemon, session.id, "worker"))?.status, "waiting", "the Agent is still waiting");

  // The Operator's message wakes it: the Container starts again for its tool
  // call, from the same spec with the same mounts.
  const sent = await postJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/messages`, daemon.token, {
    text: "Carry on and read the file back.",
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const restarted = await waitFor(
    "the worker's Container to start again after the wake",
    async () => {
      const id = await containerId(container);
      return id === null ? null : id;
    },
    { timeoutMs: 120_000, intervalMs: 100 },
  );
  assert.notEqual(restarted, runningId, "the Container was removed and restarted: it has a new id");
  // Read by the new id while the slow submit keeps it up.
  const mountsAfter: ContainerMount[] = await containerMountsOf(restarted);
  assert.deepEqual(mountsAfter, mountsBefore, "the restarted Container mounts exactly what it mounted before");

  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  const worker = await transcriptOf(daemon, session.id, "worker");
  // The file written before the wait is still there: it lives in the mounts.
  const read = toolResults(worker, "bash")[0] as TranscriptEntry;
  assert.ok(read !== undefined, "the worker ran its read after the wake");
  assert.equal(textOf(read).trim(), "kept while waiting");
  const human = worker.filter((entry) => entry.purpose === "human");
  assert.equal(human.length, 1, "the wake message was delivered once");
  // The Container was removed and started again: `container` went stopped → running.
  assert.equal(worker.filter((entry) => entry.purpose === "nudge").length, 0);
});

test("a waiting Agent with a live Job keeps its Container until the Job ends", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-job-container-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // 1: a Job that outlives the idle grace by far.
        {
          toolCalls: [
            {
              id: "b1",
              name: "bash",
              arguments: { command: "sh -c 'sleep 4; echo done'", background: true },
            },
          ],
        },
        // 2: wait for it: the Job's process is inside the Container.
        { toolCalls: [{ id: "w1", name: "wait", arguments: { for: ["job_completed"], timeout: 60_000 } }] },
        // 3: submit once the Job has reported back.
        SUBMIT("waited with a Job running", "Waited for a Job that outlived the idle grace."),
      ],
      reviewer: [
        { toolCalls: [{ id: "a1", name: "accept_result", arguments: { feedback: "accepted", verification: ["read the transcript"] } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  // The same short grace as the other test: a Container with no live Job would
  // go long before the 4 s Job ends.
  await setIdleGrace(daemon, 0.5);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Start a slow Job, wait for it, then submit.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const container = containerName(session.id, "worker");

  await waitForAgent(daemon, session.id, "worker", "waiting", (agent) => agent.status === "waiting");
  const upBefore = await containerId(container);
  assert.notEqual(upBefore, null, "the Container is up when the wait starts");

  // Wait out more than two grace periods while the Job runs: the Container is
  // still there, because a Job's process lives in it.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const stillThere = await agentOf(daemon, session.id, "worker");
  assert.equal(stillThere?.status, "waiting", "the Agent is waiting for the Job");
  assert.equal(stillThere?.container, "running", "the Container was kept while the Job ran");
  assert.equal(await containerId(container), upBefore, "it is the same Container, not a new one");

  // The Job ends: its completion message wakes the Agent and the Session completes.
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  const worker = await transcriptOf(daemon, session.id, "worker");
  const completions = worker.filter((entry) => entry.purpose === "job-completed");
  assert.equal(completions.length, 1, "one completion message, delivered as the wake");
  assert.equal(typeof completions[0]?.waitWakeId, "string", "the completion message is the wait's wake message");
  assert.match(textOf(completions[0] as TranscriptEntry), /exit code 0/);
});

test("a job_completed wait survives a SIGKILL: the restarted daemon delivers the Job's completion message once", async (t) => {
  const dir = tempDir(t, "pat-a-mat-wait-job-kill-");
  const home = path.join(dir, "home");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // 1: a Job that outlives the crash.
        {
          toolCalls: [
            { id: "b1", name: "bash", arguments: { command: "sh -c 'sleep 3; echo done; exit 0'", background: true } },
          ],
        },
        // 2: wait for it.
        { toolCalls: [{ id: "w1", name: "wait", arguments: { for: ["job_completed"], timeout: 60_000 } }] },
        // 3: submit once the Job has reported back.
        SUBMIT("waited across a crash", "The Job finished while the daemon was down; the wait woke it once."),
      ],
      reviewer: [
        { toolCalls: [{ id: "a1", name: "accept_result", arguments: { feedback: "accepted", verification: ["read the transcript"] } }] },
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
    prompt: "Start a slow Job and wait for it across a crash.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  await waitForAgent(daemon, session.id, "worker", "waiting", (agent) => agent.status === "waiting");
  const jobsBefore = await jobsOf(daemon, session.id);
  assert.equal(jobsBefore[0]?.status, "running", "the Job is running in the kept Container when the daemon dies");

  // The daemon is killed while the Agent waits and its Job runs on.
  await daemon.crash();
  daemon = await startDaemonProcess({ home, env });
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const worker = await transcriptOf(daemon, session.id, "worker");
  const completions = worker.filter((entry) => entry.purpose === "job-completed");
  assert.equal(completions.length, 1, "the Job's completion message was delivered exactly once, across the crash");
  assert.equal(completions[0]?.jobId, "job-1");
  assert.match(textOf(completions[0] as TranscriptEntry), /exit code 0/);
  assert.equal(worker.filter((entry) => entry.purpose === "nudge").length, 0);
  assert.equal(worker.filter((entry) => entry.role === "assistant").length, 3, "one turn per scripted turn");
  const jobsAfter = await jobsOf(daemon, session.id);
  assert.equal(jobsAfter[0]?.status, "exited");
  assert.equal(jobsAfter[0]?.exitCode, 0);
  assert.equal(jobsAfter[0]?.completionDelivered, true);
});

/** One Agent's Jobs, through the API. */
async function jobsOf(
  daemon: DaemonHandle,
  sessionId: string,
): Promise<Array<{ id: string; status: string; exitCode: number | null; completionDelivered: boolean }>> {
  const { status, body } = await getJson(`${daemon.url}/api/sessions/${sessionId}/agents/worker/jobs`, daemon.token);
  assert.equal(status, 200, `jobs: ${JSON.stringify(body)}`);
  return (body as { jobs: Array<{ id: string; status: string; exitCode: number | null; completionDelivered: boolean }> })
    .jobs;
}
