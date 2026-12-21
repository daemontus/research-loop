/**
 * Seam 1: the Container lifecycle (ticket 12) — with real rootless Podman
 * Containers and scripted faux turns.
 *
 * "Stopped" means the Container is **removed** (`podman stop` + `rm`): its
 * processes and anything in its rootfs are gone, `podman ps -a` shows no
 * Container for the Agent, and every mount (the Sandbox view, scratch, Notes,
 * `/skills`, the Cache path views) survives. The next tool call starts a new
 * Container from the same spec, so files survive and processes do not.
 *
 * The suite covers:
 *
 * 1. the acceptance path: an idle Agent's Container is stopped after the grace,
 *    a human message wakes the Agent, its Container restarts with a new id and
 *    the same mounts, and the files written earlier are still there;
 * 2. a paused Session: its Agents are idle, their Containers stop after the
 *    grace, resuming restarts one lazily with the files intact, and aborting
 *    while stopped leaves nothing behind;
 * 3. the grace period is a Setting: the default is ten minutes, a change
 *    applies at once (also to an Agent that is already idle), and a Session
 *    that finishes before the grace cancels its pending stop;
 * 4. human messages: the endpoint's validation, a pending message that
 *    survives a daemon restart and is delivered exactly once, the return to
 *    the Session state, and a control tool refused inside a human turn;
 * 5. a daemon that is stopped while an Agent is idle (a timer pending) exits
 *    promptly.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { startDaemon } from "../src/daemon/server.ts";
import {
  DEFAULT_IDLE_GRACE_SECONDS,
  HumanMessage as HumanMessageSchema,
  HumanMessageListResponse as HumanMessageListResponseSchema,
  type ApiError,
  type HumanMessage,
  type Session,
} from "../src/schema.ts";
import {
  getBytes,
  getJson,
  postJson,
  putJson,
  removeTestHome,
  sendMethod,
  startDaemonProcess,
  TEST_DISK_GUARD_ENV,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { containerId, containerMountsOf, containersWithLabel } from "./helpers/podman.ts";
import { flattenedTree, reviewerNotesDir } from "./helpers/sandbox.ts";
import {
  isErrorResult,
  readTrace,
  sessionOf,
  settle,
  textOf,
  toolResults,
  transcriptOf,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function homeDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-lifecycle-home-"));
}

/** A daemon starter for one data directory: the test's `after` hook stops it, then removes the directory. */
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

/** Is a process matching `pattern` running on the host? */
function processRunning(pattern: string): boolean {
  try {
    execFileSync("pgrep", ["-f", pattern], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function launch(daemon: DaemonHandle, request: Record<string, unknown> = {}): Promise<string> {
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Do the task.",
    model: "faux/m1",
    ...request,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  return sessionOf(launched.body).id;
}

async function setGrace(daemon: DaemonHandle, seconds: number): Promise<void> {
  const response = await putJson(`${daemon.url}/api/settings`, daemon.token, { idleGraceSeconds: seconds });
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

async function sessionOfId(daemon: DaemonHandle, sessionId: string): Promise<Session> {
  const response = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return sessionOf(response.body);
}

/** The Agent's `container` state as the API reports it. */
async function containerStateOf(daemon: DaemonHandle, sessionId: string, slot: string): Promise<string> {
  const session = await sessionOfId(daemon, sessionId);
  const agent = session.agents.find((candidate) => candidate.slot === slot);
  assert.ok(agent !== undefined, `the Session has a ${slot} Agent`);
  return agent.container;
}

/** Poll an Agent's transcript until one entry matches. */
async function waitForEntry(
  daemon: DaemonHandle,
  sessionId: string,
  slot: string,
  what: string,
  predicate: (entry: Awaited<ReturnType<typeof transcriptOf>>[number]) => boolean,
) {
  return await waitFor(
    what,
    async () => {
      const entries = await transcriptOf(daemon, sessionId, slot);
      return entries.find(predicate) ?? null;
    },
    { timeoutMs: 60_000, intervalMs: 150 },
  );
}

async function sendHumanMessage(
  daemon: DaemonHandle,
  sessionId: string,
  slot: string,
  text: string,
): Promise<HumanMessage> {
  const response = await postJson(
    `${daemon.url}/api/sessions/${sessionId}/agents/${slot}/messages`,
    daemon.token,
    { text },
  );
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.ok(Value.Check(HumanMessageSchema, response.body), `a HumanMessage: ${JSON.stringify(response.body)}`);
  return response.body as HumanMessage;
}

async function waitForContainer(daemon: DaemonHandle, sessionId: string, slot: string): Promise<string> {
  const name = `pat-a-mat-${sessionId}-${slot}`;
  return await waitFor(
    `the ${slot} Container to be up`,
    async () => await containerId(name),
    { timeoutMs: 60_000, intervalMs: 100 },
  );
}

async function waitForNoContainers(sessionId: string, what: string): Promise<void> {
  await waitFor(
    what,
    async () => ((await containersWithLabel(`pat-a-mat.session=${sessionId}`)).length === 0 ? true : null),
    { timeoutMs: 60_000, intervalMs: 100 },
  );
}

test("an idle Agent's Container is stopped after the grace, and a human message wakes it in a new Container with the same mounts and its files", async (t) => {
  const dir = tempDir(t, "pat-a-mat-lifecycle-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // Phase 1: write a file into the Sandbox, then submit it (Checkpoint).
        {
          text: "Writing the note.",
          toolCalls: [{ name: "write_file", arguments: { path: "note.txt", content: "first line\n" } }],
        },
        {
          text: "Submitting.",
          toolCalls: [
            { name: "submit_result", arguments: { summary: "wrote note.txt", report: "Wrote note.txt in /sandbox." } },
          ],
        },
        // Human message 1 (at awaiting_final_approval): add a line, start a
        // lingering process and put a file in the Container's own rootfs.
        {
          text: "Adding a second line and starting a long sleep.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command:
                  "printf 'second line\\n' >> /sandbox/note.txt; " +
                  "echo container-only > /tmp/only-in-the-container.txt; " +
                  "(nohup sleep 301 >/dev/null 2>&1 & echo $! > /scratch/pid); " +
                  "echo started",
              },
            },
          ],
        },
        { text: "Done with the message." },
        // Human message 2 (after the Container was stopped and restarted): read
        // the files and look for what the Container kept.
        {
          text: "Checking the files.",
          toolCalls: [
            { name: "read_file", arguments: { path: "note.txt" } },
            {
              name: "bash",
              arguments: {
                command:
                  "echo pid-file=$(cat /scratch/pid); " +
                  "if [ -e /tmp/only-in-the-container.txt ]; then echo TMP-PRESENT; else echo TMP-GONE; fi; " +
                  "ls -1 /sandbox",
              },
            },
          ],
        },
        { text: "The note has both lines." },
      ],
      reviewer: [
        { text: "Reading the note.", toolCalls: [{ name: "read_file", arguments: { path: "note.txt" } }] },
        {
          text: "Accepting.",
          toolCalls: [{ name: "accept_result", arguments: { feedback: "fine", verification: ["read note.txt"] } }],
        },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace } });
  t.after(() => daemon.stop());

  // A short grace period instead of the 10-minute default (the Setting).
  const initial = (await getJson(`${daemon.url}/api/settings`, daemon.token)).body as {
    idleGraceSeconds: number;
  };
  assert.equal(initial.idleGraceSeconds, DEFAULT_IDLE_GRACE_SECONDS, "the default is 600 s: ten minutes");
  await setGrace(daemon, 2);

  const sessionId = await launch(daemon);
  const label = `pat-a-mat.session=${sessionId}`;
  const name = `pat-a-mat-${sessionId}-worker`;
  await waitForStatus(daemon, sessionId, ["awaiting_final_approval"]);

  // The worker's Container was removed to freeze its Checkpoint and the
  // reviewer's went with its Review view: no Container is up while the Session
  // waits — and nothing has been stopped by the grace yet.
  assert.deepEqual(await containersWithLabel(label), [], "no Container is up at awaiting_final_approval");
  assert.equal(await containerStateOf(daemon, sessionId, "worker"), "stopped");

  // A human message to the worker wakes it: it runs a turn with the message.
  const first = await sendHumanMessage(
    daemon,
    sessionId,
    "worker",
    "Append a second line to note.txt and start a long sleep.",
  );
  assert.equal(first.deliveredAt, null, "the message is pending until it reaches the transcript");

  // The Agent's Container is up now (the human turn called a tool), and the
  // Session is still waiting for Final approval. Its id and mounts are taken
  // first, while it is certainly there.
  const firstContainerId = await waitForContainer(daemon, sessionId, "worker");
  const firstMounts = await containerMountsOf(name);
  assert.ok(
    firstMounts.some((mount) => mount.destination === "/sandbox"),
    "the worker's Container mounts its Sandbox view",
  );
  const humanEntry = await waitForEntry(daemon, sessionId, "worker", "the human message in the transcript", (entry) => {
    return entry.humanMessageId === first.id;
  });
  assert.equal(humanEntry.source, "operator");
  assert.equal(humanEntry.purpose, "human");
  assert.equal(humanEntry.role, "user");
  assert.match(textOf(humanEntry), /Append a second line to note\.txt/);
  await waitForEntry(daemon, sessionId, "worker", "the worker's answer to the human message", (entry) =>
    entry.role === "assistant" && textOf(entry) === "Done with the message.",
  );
  assert.equal((await sessionOfId(daemon, sessionId)).status, "awaiting_final_approval");
  assert.equal(await containerStateOf(daemon, sessionId, "worker"), "running");
  assert.equal(processRunning("slee[p] 301"), true, "the lingering process runs in the Container");

  // Idle for the grace period: the Container is stopped — removed.
  await waitForNoContainers(sessionId, "the idle worker's Container to be stopped by the grace period");
  const afterStop = await sessionOfId(daemon, sessionId);
  assert.equal(afterStop.status, "awaiting_final_approval", "it was the grace period, not the end of the Session");
  assert.equal(await containerStateOf(daemon, sessionId, "worker"), "stopped");
  assert.equal(processRunning("slee[p] 301"), false, "the Container's processes went with it");
  assert.equal(await containerId(name), null, "podman ps -a shows no Container for the Agent");

  // A second human message wakes the Agent again: a new Container starts from
  // the same spec, with the same mounts.
  const second = await sendHumanMessage(daemon, sessionId, "worker", "Read note.txt again and report.");
  await waitForEntry(daemon, sessionId, "worker", "the second human message in the transcript", (entry) => {
    return entry.humanMessageId === second.id;
  });
  await waitForEntry(daemon, sessionId, "worker", "the worker's answer to the second message", (entry) =>
    entry.role === "assistant" && textOf(entry) === "The note has both lines.",
  );
  const secondContainerId = await containerId(name);
  assert.ok(secondContainerId !== null, "the Container restarted for the tool calls");
  assert.notEqual(secondContainerId, firstContainerId, "it is a new Container");
  assert.deepEqual(await containerMountsOf(name), firstMounts, "with the same mounts");

  const workerEntries = await transcriptOf(daemon, sessionId, "worker");
  const readResult = toolResults(workerEntries, "read_file").at(-1);
  assert.ok(readResult !== undefined, "the read_file tool result is in the transcript");
  assert.match(textOf(readResult), /first line/, "the line written before the stop is still there");
  assert.match(textOf(readResult), /second line/, "and so is the line written after it");
  const bashResult = toolResults(workerEntries, "bash").at(-1);
  assert.ok(bashResult !== undefined);
  assert.match(textOf(bashResult), /pid-file=\d+/, "/scratch is a mount, so its file survived the stop");
  assert.match(textOf(bashResult), /TMP-GONE/, "the Container's own rootfs (/tmp) did not survive");
  assert.match(textOf(bashResult), /note\.txt/);

  // Final approval completes the Session and removes what is left.
  const approved = await postJson(`${daemon.url}/api/sessions/${sessionId}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(sessionOf(approved.body).status, "completed");
  assert.deepEqual(await containersWithLabel(label), []);

  // Both human messages are recorded exactly once.
  const withHuman = workerEntries.filter((entry) => entry.humanMessageId !== undefined);
  assert.deepEqual(
    withHuman.map((entry) => entry.humanMessageId),
    [first.id, second.id],
    "one entry per human message",
  );
  const listed = await getJson(`${daemon.url}/api/sessions/${sessionId}/agents/worker/messages`, daemon.token);
  assert.equal(listed.status, 200);
  assert.ok(Value.Check(HumanMessageListResponseSchema, listed.body));
  const messages = (listed.body as { messages: HumanMessage[] }).messages;
  assert.deepEqual(
    messages.map((message) => message.id),
    [first.id, second.id],
  );
  assert.ok(messages.every((message) => message.deliveredAt !== null), "both are delivered");
});

test("a paused Session's Agents are idle: their Containers stop after the grace, resuming restarts one with the files intact, and aborting while stopped leaves nothing", async (t) => {
  const dir = tempDir(t, "pat-a-mat-paused-idle-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Working.",
          toolCalls: [
            { name: "bash", arguments: { command: "printf 'saved\\n' > /sandbox/work.txt; sleep 2" } },
          ],
        },
        { text: "Reading it back.", toolCalls: [{ name: "read_file", arguments: { path: "work.txt" } }] },
        {
          text: "Submitting.",
          toolCalls: [
            { name: "submit_result", arguments: { summary: "wrote work.txt", report: "Wrote work.txt in /sandbox." } },
          ],
        },
      ],
      reviewer: [
        { text: "Reading.", toolCalls: [{ name: "read_file", arguments: { path: "work.txt" } }] },
        { text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace } });
  t.after(() => daemon.stop());

  // A long grace first: the Container of a paused Agent is not stopped yet...
  await setGrace(daemon, 300);
  const sessionId = await launch(daemon, { autoApproveFinal: true });
  await waitFor("the worker's first model request", async () => (readTrace(trace).length >= 1 ? true : null));
  const paused = await postJson(`${daemon.url}/api/sessions/${sessionId}/pause`, daemon.token, {});
  assert.equal(paused.status, 200);
  const workerName = `pat-a-mat-${sessionId}-worker`;
  // The tool call ends, and the next model request parks at the pause gate.
  await waitFor("the worker's Container to be up", async () => (await containerId(workerName)) !== null ? true : null);
  const firstContainerId = await containerId(workerName);
  await settle(2_600);
  assert.equal(readTrace(trace).length, 1, "no new request reaches the Provider while paused");
  assert.equal(await containerId(workerName), firstContainerId, "an idle Agent is not stopped before its grace ends");

  // ...and shortening the grace period applies at once, to the idle Agent.
  await setGrace(daemon, 0.4);
  await waitForNoContainers(sessionId, "the parked worker's Container to be stopped after the shorter grace");
  const whilePaused = await sessionOfId(daemon, sessionId);
  assert.equal(whilePaused.paused, true);
  assert.equal(whilePaused.status, "worker_working");
  assert.equal(await containerStateOf(daemon, sessionId, "worker"), "stopped");
  assert.equal(readTrace(trace).length, 1, "still no request while paused");

  // Resume: the parked request goes out, the next tool call restarts the
  // Container lazily, and the file written before the stop is still there.
  const resumed = await postJson(`${daemon.url}/api/sessions/${sessionId}/resume`, daemon.token, {});
  assert.equal(resumed.status, 200);
  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  const entries = await transcriptOf(daemon, sessionId, "worker");
  const read = toolResults(entries, "read_file")[0];
  assert.ok(read !== undefined, "the worker read the file back in a restarted Container");
  assert.match(textOf(read), /saved/, "the file written into /sandbox before the stop survived");
  assert.equal(readTrace(trace).length, 5, "the worker's three requests and the reviewer's two");
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${sessionId}`), []);

  // A paused Session whose Container was stopped can be aborted cleanly. The
  // faux script is read at launch, so a rewritten file gives this Session a
  // script of its own.
  writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Starting a background sleep.",
          toolCalls: [
            {
              name: "bash",
              arguments: {
                command: "(nohup sleep 47 >/dev/null 2>&1 & echo $! > /scratch/pid); sleep 2; echo started",
              },
            },
          ],
        },
        { text: "Waiting." },
      ],
      reviewer: [
        { text: "Reading.", toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
        { text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
      ],
    },
  });
  const abortId = await launch(daemon, { autoApproveFinal: true });
  await waitFor("the second Session's first model request", async () => (readTrace(trace).length >= 6 ? true : null));
  const pausedAgain = await postJson(`${daemon.url}/api/sessions/${abortId}/pause`, daemon.token, {});
  assert.equal(pausedAgain.status, 200);
  const abortWorker = `pat-a-mat-${abortId}-worker`;
  await waitFor("the second worker's Container to be up", async () =>
    (await containerId(abortWorker)) !== null ? true : null,
  );
  await waitFor("the background sleep to run in the Container", async () =>
    processRunning("slee[p] 47") ? true : null,
  );
  await waitForNoContainers(abortId, "the second Session's idle Container to be stopped after the grace");
  // The Container was removed; Podman kills what ran inside it as it goes, so
  // the process is gone — waited for rather than assumed, because a host at
  // load can take a moment to reap it.
  await waitFor("the Container's process to be gone", async () => (processRunning("slee[p] 47") ? null : true));
  assert.equal(processRunning("slee[p] 47"), false, "stopping the Container killed what ran inside it");
  assert.equal(readTrace(trace).length, 6, "the parked request was never sent");

  const aborted = await postJson(`${daemon.url}/api/sessions/${abortId}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  const abortedSession = sessionOf(aborted.body);
  assert.equal(abortedSession.status, "aborted");
  assert.equal(abortedSession.paused, false);
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${abortId}`), []);
  assert.equal(await containerStateOf(daemon, abortId, "worker"), "stopped");
  const requestCount = readTrace(trace).length;
  await settle(600);
  assert.equal(readTrace(trace).length, requestCount, "an aborted Session makes no further request");
});

test("a human message waits while the Session is paused, survives a daemon restart, is delivered exactly once, and a control tool is refused in its turn", async (t) => {
  const dir = tempDir(t, "pat-a-mat-human-");
  const home = homeDir();
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done in /sandbox." } }],
        },
        // Human turn 1: a control tool is not legal while the Session waits.
        {
          text: "Trying to submit again.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "again", report: "Again." } }],
        },
        { text: "Understood: I cannot submit now." },
        // Human turn 2.
        { text: "Second message received." },
      ],
      reviewer: [
        { text: "Reading.", toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
        { text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
      ],
    },
  });
  const start = daemonStarter(home, { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace }, t);
  let daemon = await start();

  const sessionId = await launch(daemon);
  await waitForStatus(daemon, sessionId, ["awaiting_final_approval"]);
  assert.equal(readTrace(trace).length, 3, "the worker's submission and the reviewer's two requests");
  // The daemon is restarted on a fresh port, so the URL is built each time.
  const messagesUrl = (): string => `${daemon.url}/api/sessions/${sessionId}/agents/worker/messages`;
  const errorOf = (body: unknown): ApiError["error"] => (body as ApiError).error;

  // Unknown Session, unknown Slot and wrong methods.
  const unknownSession = await postJson(
    `${daemon.url}/api/sessions/ses_nope/agents/worker/messages`,
    daemon.token,
    { text: "hello" },
  );
  assert.equal(unknownSession.status, 404);
  assert.equal(errorOf(unknownSession.body).code, "not_found");
  const unknownSlot = await postJson(
    `${daemon.url}/api/sessions/${sessionId}/agents/planner/messages`,
    daemon.token,
    { text: "hello" },
  );
  assert.equal(unknownSlot.status, 404);
  assert.equal(errorOf(unknownSlot.body).code, "not_found");
  assert.equal((await sendMethod(messagesUrl(), daemon.token, "DELETE")).status, 405);
  assert.equal((await sendMethod(messagesUrl(), daemon.token, "PUT")).status, 405);

  // Bad bodies: no text, empty text, blank text, wrong types, unknown fields.
  for (const body of [{}, { text: "" }, { text: "   " }, { text: 5 }, { text: "hello", note: "x" }]) {
    const refused = await postJson(messagesUrl(), daemon.token, body);
    assert.equal(refused.status, 400, `body ${JSON.stringify(body)} is refused`);
    assert.equal(errorOf(refused.body).code, "invalid_request");
  }

  // While the Session is paused, a human message is stored as pending and
  // nothing runs.
  const paused = await postJson(`${daemon.url}/api/sessions/${sessionId}/pause`, daemon.token, {});
  assert.equal(paused.status, 200);
  const first = await sendHumanMessage(daemon, sessionId, "worker", "Please have another look.");
  assert.equal(first.deliveredAt, null);
  await settle(900);
  assert.equal(readTrace(trace).length, 3, "a paused Session delivers nothing");
  const pending = await getJson(messagesUrl(), daemon.token);
  assert.equal(pending.status, 200);
  assert.deepEqual(
    (pending.body as { messages: HumanMessage[] }).messages.map((message) => [message.id, message.deliveredAt]),
    [[first.id, null]],
    "the message is pending",
  );
  const beforeCrash = await transcriptOf(daemon, sessionId, "worker");
  assert.equal(beforeCrash.some((entry) => entry.humanMessageId !== undefined), false);

  // A crash and a restart: the pending message is still there.
  await daemon.crash();
  daemon = await start();
  const recovered = await sessionOfId(daemon, sessionId);
  assert.equal(recovered.status, "awaiting_final_approval");
  assert.equal(recovered.paused, true, "a paused Session is recovered paused");
  const reloaded = await getJson(messagesUrl(), daemon.token);
  assert.deepEqual(
    (reloaded.body as { messages: HumanMessage[] }).messages.map((message) => message.id),
    [first.id],
  );
  assert.equal(readTrace(trace).length, 3, "the restart made no request");

  // Resume: the message is delivered, once, in a turn where no control tool is
  // legal.
  const resumed = await postJson(`${daemon.url}/api/sessions/${sessionId}/resume`, daemon.token, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const answer = await waitForEntry(daemon, sessionId, "worker", "the worker's answer to the human message", (entry) =>
    entry.role === "assistant" && textOf(entry) === "Understood: I cannot submit now.",
  );
  assert.ok(answer.seq > 1);
  const entries = await transcriptOf(daemon, sessionId, "worker");
  const humanEntries = entries.filter((entry) => entry.humanMessageId === first.id);
  assert.equal(humanEntries.length, 1, "the message is recorded exactly once");
  assert.equal(humanEntries[0]?.source, "operator");
  assert.equal(humanEntries[0]?.purpose, "human");

  // The control tool call was refused with a Correction and changed nothing.
  const correction = entries.filter(
    (entry) => entry.role === "toolResult" && (entry.message as { toolName?: string }).toolName === "submit_result",
  )[1];
  assert.ok(correction !== undefined, "the second submit_result is in the transcript");
  assert.equal(isErrorResult(correction), true);
  assert.match(textOf(correction), /^Correction: /);
  assert.match(textOf(correction), /it is not the worker's turn/);
  assert.match(textOf(correction), /Legal control tools for you now: none/);
  const accepted = entries.filter(
    (entry) =>
      entry.role === "toolResult" &&
      (entry.message as { toolName?: string }).toolName === "submit_result" &&
      !isErrorResult(entry),
  );
  assert.equal(accepted.length, 1, "only the phase's own submit_result was accepted");

  // The Session is back where it was; the message is marked delivered; the two
  // faux requests of the human turn were made.
  const afterTurn = await sessionOfId(daemon, sessionId);
  assert.equal(afterTurn.status, "awaiting_final_approval");
  assert.equal(afterTurn.agents.find((agent) => agent.slot === "worker")?.status, "idle");
  assert.equal(readTrace(trace).length, 5, "the human turn made two model requests");
  const delivered = await getJson(messagesUrl(), daemon.token);
  assert.notEqual((delivered.body as { messages: HumanMessage[] }).messages[0]?.deliveredAt, null);

  // Another restart: nothing is delivered a second time.
  await daemon.stop();
  daemon = await start();
  await settle(800);
  assert.equal(readTrace(trace).length, 5, "no request after the restart");
  const again = await transcriptOf(daemon, sessionId, "worker");
  assert.equal(again.filter((entry) => entry.humanMessageId === first.id).length, 1, "still exactly one entry");

  // A second message now wakes the worker at once (the Session is not paused).
  const second = await sendHumanMessage(daemon, sessionId, "worker", "One more thing.");
  await waitForEntry(daemon, sessionId, "worker", "the worker's answer to the second message", (entry) =>
    entry.role === "assistant" && textOf(entry) === "Second message received.",
  );
  assert.equal(readTrace(trace).length, 6, "the second message made one more request");
  assert.equal((await sessionOfId(daemon, sessionId)).status, "awaiting_final_approval");

  // A completed Session takes no more messages.
  const approved = await postJson(`${daemon.url}/api/sessions/${sessionId}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(sessionOf(approved.body).status, "completed");
  const refused = await postJson(messagesUrl(), daemon.token, { text: "too late" });
  assert.equal(refused.status, 409);
  assert.equal(errorOf(refused.body).code, "invalid_state");
  assert.match(errorOf(refused.body).message, /completed/);
  const listed = await getJson(messagesUrl(), daemon.token);
  assert.deepEqual(
    (listed.body as { messages: HumanMessage[] }).messages.map((message) => message.id),
    [first.id, second.id],
  );
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${sessionId}`), []);
});

test("the one idle timer is armed while Agents wait, and a Session that ends or is aborted before the grace leaves no pending stop", async (t) => {
  const dir = tempDir(t, "pat-a-mat-timer-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done in /sandbox." } }],
        },
      ],
      reviewer: [
        { text: "Reading.", toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
        { text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
      ],
    },
  });
  const home = homeDir();
  const token = "pat_lifecycle-in-process";
  const daemon = await startDaemon({
    home,
    port: 0,
    env: { ...process.env, ...TEST_DISK_GUARD_ENV, PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_TOKEN: token },
    log: () => {},
  });
  t.after(async () => {
    await daemon.close();
    removeTestHome(home);
  });
  const idle = daemon.factory.idle;
  const api = async (route: string): Promise<Session> => {
    const response = await getJson(`${daemon.url}${route}`, token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return sessionOf(response.body);
  };
  const post = async (route: string): Promise<void> => {
    const response = await postJson(`${daemon.url}${route}`, token, {});
    assert.equal(response.status, 200, JSON.stringify(response.body));
  };

  // A Session that waits for Final approval with the 10-minute default: both
  // Agents are idle, one timer is armed, and each has a fresh 10-minute grace.
  assert.equal(idle.size, 0);
  assert.equal(idle.armed, false);
  const waiting = sessionOf(
    (
      await postJson(`${daemon.url}/api/sessions`, token, {
        prompt: "Do the task.",
        model: "faux/m1",
      })
    ).body,
  );
  const deadline = Date.now() + 60_000;
  while ((await api(`/api/sessions/${waiting.id}`)).status !== "awaiting_final_approval") {
    assert.ok(Date.now() < deadline, "the Session should reach awaiting_final_approval");
    await settle(100);
  }
  assert.equal(idle.size, 2, "both idle Agents are watched");
  assert.equal(idle.armed, true, "and one timer is armed for both");
  for (const slot of ["worker", "reviewer"]) {
    const due = idle.deadlineOf(waiting.id, slot);
    assert.ok(due !== null, `the ${slot} has a deadline`);
    assert.ok(due > Date.now() + 550_000, `the ${slot}'s grace is the 10-minute default`);
  }

  // Final approval ends the Session before any grace is over: nothing is left
  // to stop and the timer is gone.
  await post(`/api/sessions/${waiting.id}/final-approval`);
  assert.equal((await api(`/api/sessions/${waiting.id}`)).status, "completed");
  assert.equal(idle.size, 0);
  assert.equal(idle.armed, false);

  // An aborted Session clears its idle Agents the same way.
  const aborting = sessionOf(
    (
      await postJson(`${daemon.url}/api/sessions`, token, {
        prompt: "Do the task.",
        model: "faux/m1",
      })
    ).body,
  );
  while ((await api(`/api/sessions/${aborting.id}`)).status !== "awaiting_final_approval") {
    assert.ok(Date.now() < deadline, "the second Session should reach awaiting_final_approval");
    await settle(100);
  }
  assert.equal(idle.size, 2);
  assert.equal(idle.armed, true);
  await post(`/api/sessions/${aborting.id}/abort`);
  assert.equal((await api(`/api/sessions/${aborting.id}`)).status, "aborted");
  assert.equal(idle.size, 0);
  assert.equal(idle.armed, false);

  // A Session with the auto-approval flag never waits, and leaves nothing.
  const auto = sessionOf(
    (
      await postJson(`${daemon.url}/api/sessions`, token, {
        prompt: "Do the task.",
        model: "faux/m1",
        autoApproveFinal: true,
      })
    ).body,
  );
  while ((await api(`/api/sessions/${auto.id}`)).status !== "completed") {
    assert.ok(Date.now() < deadline, "the auto-approved Session should complete");
    await settle(100);
  }
  assert.equal(idle.size, 0);
  assert.equal(idle.armed, false);

  // Closing the Factory clears the timer of an idle Agent at once.
  const closing = sessionOf(
    (
      await postJson(`${daemon.url}/api/sessions`, token, {
        prompt: "Do the task.",
        model: "faux/m1",
      })
    ).body,
  );
  while ((await api(`/api/sessions/${closing.id}`)).status !== "awaiting_final_approval") {
    assert.ok(Date.now() < deadline, "the last Session should reach awaiting_final_approval");
    await settle(100);
  }
  assert.equal(idle.armed, true);
  await daemon.close();
  assert.equal(idle.armed, false, "a closed Factory holds no idle timer");
  assert.equal(idle.size, 0);
});

test("a daemon stopped with an idle timer pending exits promptly on SIGTERM", async (t) => {
  const dir = tempDir(t, "pat-a-mat-sigterm-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done in /sandbox." } }],
        },
      ],
      reviewer: [
        { text: "Reading.", toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
        { text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  let stopped = false;
  t.after(async () => {
    if (!stopped) await daemon.stop();
  });

  // A long grace period, so the idle timer is armed and far from firing.
  await setGrace(daemon, 300);
  const sessionId = await launch(daemon);
  await waitForStatus(daemon, sessionId, ["awaiting_final_approval"]);

  const startedStopping = Date.now();
  await daemon.stop();
  stopped = true;
  const elapsed = Date.now() - startedStopping;
  // `stop()` sends SIGTERM and SIGKILLs after 5 s: an exit with no signal and
  // code 0 is a daemon that shut down on its own, with the idle timer pending.
  const exit = daemon.exitInfo();
  assert.equal(
    exit?.signal ?? null,
    null,
    `the daemon stopped on its own on SIGTERM (took ${elapsed} ms); it was not killed`,
  );
  assert.equal(exit?.code, 0, `the daemon exited cleanly (took ${elapsed} ms)`);
});

test("a Container is up during a review round and the worker waits idle beside it without being stopped", async (t) => {
  // The reviewer works; the worker is idle the whole round with the default
  // 10-minute grace. With a short grace it would be stopped (its Container is
  // already gone at that point: it went with the Checkpoint freeze), while the
  // reviewer's Container must stay up while the reviewer works.
  const dir = tempDir(t, "pat-a-mat-review-idle-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "Writing.", toolCalls: [{ name: "write_file", arguments: { path: "a.txt", content: "a\n" } }] },
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "wrote a.txt", report: "Wrote a.txt." } }],
        },
      ],
      reviewer: [
        {
          text: "A slow check.",
          toolCalls: [{ name: "bash", arguments: { command: "sleep 2; cat a.txt" } }],
        },
        { text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  await setGrace(daemon, 0.3);

  const sessionId = await launch(daemon, { autoApproveFinal: true });
  const reviewer = `pat-a-mat-${sessionId}-reviewer`;
  // The reviewer's Container is up while its tool call runs (well past the
  // 0.3 s grace), and the worker's is not: an Agent at work is not idle.
  await waitFor("the reviewer's Container to be up", async () => (await containerId(reviewer)) !== null ? true : null);
  await settle(1_000);
  assert.notEqual(await containerId(reviewer), null, "a working Agent's Container is never stopped by the grace");
  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${sessionId}`), []);
});

test("a human message to the reviewer at awaiting_final_approval runs a turn in a throw-away view and fresh Notes, and leaves nothing behind", async (t) => {
  const dir = tempDir(t, "pat-a-mat-reviewer-human-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "Writing.", toolCalls: [{ name: "write_file", arguments: { path: "a.txt", content: "from the worker\n" } }] },
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "wrote a.txt", report: "Wrote a.txt in /sandbox." } }],
        },
      ],
      reviewer: [
        { text: "Reading.", toolCalls: [{ name: "read_file", arguments: { path: "a.txt" } }] },
        { text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
        // The human turn at awaiting_final_approval: a write, then in the next
        // turn a bash call that looks at the files (a turn's tool calls run in
        // parallel, ticket 23, so the listing must not share a turn with the
        // write it shows).
        {
          text: "Writing in the view.",
          toolCalls: [
            { name: "write_file", arguments: { path: "probe.txt", content: "written in the reviewer's view\n" } },
          ],
        },
        {
          text: "Looking at the files.",
          toolCalls: [
            {
              name: "bash",
              arguments: { command: "echo in-view > probe2.txt; echo reviewer-ok; ls -1 /sandbox; ls -1 /notes" },
            },
          ],
        },
        { text: "Done looking." },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  // A long grace first, so the reviewer's Container stays up while it is checked.
  await setGrace(daemon, 60);
  const sessionId = await launch(daemon);
  await waitForStatus(daemon, sessionId, ["awaiting_final_approval"]);
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${sessionId}`), []);
  // The reviewer's Notes were deleted when it accepted the result.
  assert.equal(fs.existsSync(reviewerNotesDir(daemon.home, sessionId)), false);

  const message = await sendHumanMessage(daemon, sessionId, "reviewer", "Have another look and note what you see.");
  await waitForEntry(daemon, sessionId, "reviewer", "the reviewer's answer to the human message", (entry) =>
    entry.role === "assistant" && textOf(entry) === "Done looking.",
  );

  // Both tool calls ran: the Container started (a fresh Notes directory and a
  // throw-away Sandbox view) and nothing failed to start.
  const entries = await transcriptOf(daemon, sessionId, "reviewer");
  const human = entries.find((entry) => entry.humanMessageId === message.id);
  assert.ok(human !== undefined, "the human message is in the reviewer's transcript");
  assert.equal(human.source, "operator");
  assert.equal(human.purpose, "human");
  const write = toolResults(entries, "write_file").at(-1);
  assert.ok(write !== undefined, "the write_file tool result is in the transcript");
  assert.equal(isErrorResult(write), false, `the reviewer's write succeeded: ${textOf(write)}`);
  assert.match(textOf(write), /wrote probe\.txt \(31 bytes\)/);
  const bash = toolResults(entries, "bash").at(-1);
  assert.ok(bash !== undefined);
  assert.equal(isErrorResult(bash), false, `the reviewer's bash call succeeded: ${textOf(bash)}`);
  assert.match(textOf(bash), /reviewer-ok/);
  assert.match(textOf(bash), /a\.txt/, "the throw-away view shows the Sandbox stack (the worker's a.txt)");
  assert.match(textOf(bash), /probe\.txt/, "and what the reviewer wrote in it");
  assert.doesNotMatch(textOf(bash) + textOf(write), /could not start the Container/);

  // The Session is still waiting for Final approval, and the reviewer's
  // Container is up; shortening the grace stops it again.
  assert.equal((await sessionOfId(daemon, sessionId)).status, "awaiting_final_approval");
  assert.equal(await containerStateOf(daemon, sessionId, "reviewer"), "running");
  await setGrace(daemon, 0.3);
  await waitForNoContainers(sessionId, "the idle reviewer's Container to be stopped after the grace");
  const afterStop = await sessionOfId(daemon, sessionId);
  assert.equal(afterStop.status, "awaiting_final_approval");
  assert.equal(await containerStateOf(daemon, sessionId, "reviewer"), "stopped");
  // The turn's Notes went with its throw-away view.
  assert.equal(fs.existsSync(reviewerNotesDir(daemon.home, sessionId)), false, "no Notes left after the turn");

  // What the reviewer wrote is in no Sandbox: the export holds the worker's
  // a.txt and neither of the reviewer's files.
  const exported = await getBytes(`${daemon.url}/api/sessions/${sessionId}/export`, daemon.token);
  assert.equal(exported.status, 200);
  const tar = exported.body.toString("latin1");
  assert.ok(tar.includes("a.txt"), "the export holds the worker's file");
  assert.equal(tar.includes("probe.txt"), false, "the reviewer's throw-away write is not in the Sandbox");
  assert.equal(tar.includes("probe2.txt"), false);

  // Final approval completes it; the flattened Sandbox has no trace either, and
  // nothing is left running.
  const approved = await postJson(`${daemon.url}/api/sessions/${sessionId}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(sessionOf(approved.body).status, "completed");
  const tree = flattenedTree(daemon.home, sessionId);
  assert.equal(fs.existsSync(path.join(tree, "a.txt")), true);
  assert.equal(fs.existsSync(path.join(tree, "probe.txt")), false);
  assert.equal(fs.existsSync(path.join(tree, "probe2.txt")), false);
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${sessionId}`), []);
  assert.equal(fs.existsSync(reviewerNotesDir(daemon.home, sessionId)), false);
});

test("a human message sent while the worker works is delivered at the next turn boundary, once, before any nudge, and is not counted as one", async (t) => {
  const dir = tempDir(t, "pat-a-mat-mid-phase-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        // Turn 1: the opening task message is answered with text only, slowly
        // enough that the Operator's message arrives while the turn runs.
        { text: "Thinking about the task.", delayMs: 2_500 },
        // Turn 2: the human message, delivered at the turn boundary.
        { text: "Answering the Operator." },
        // Turns 3-5: the three nudges the phase allows; the last hands over.
        { text: "Still thinking." },
        { text: "Really thinking." },
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done in /sandbox." } }],
        },
      ],
      reviewer: [
        { text: "Looking.", toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
        { text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace } });
  t.after(() => daemon.stop());

  const sessionId = await launch(daemon, { autoApproveFinal: true });
  await waitFor("the worker's first model request", async () => (readTrace(trace).length >= 1 ? true : null));
  const inPhase = await sessionOfId(daemon, sessionId);
  assert.equal(inPhase.status, "worker_working", "the message is sent while the worker is in its phase");
  const message = await sendHumanMessage(daemon, sessionId, "worker", "Also keep the answer short.");

  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.equal(readTrace(trace).length, 7, "the worker's five requests and the reviewer's two");

  const entries = await transcriptOf(daemon, sessionId, "worker");
  const humans = entries.filter((entry) => entry.humanMessageId === message.id);
  assert.equal(humans.length, 1, "the human message is recorded exactly once");
  const human = humans[0] as (typeof entries)[number];
  assert.equal(human.source, "operator");
  assert.equal(human.purpose, "human");
  assert.equal(human.role, "user");
  assert.match(textOf(human), /Also keep the answer short\./);
  const delivery = human.seq;

  // The turns, in order: the opening message's turn, the human message, the
  // turn that answers it, then the three nudges (the last one hands over).
  const assistants = entries.filter((entry) => entry.role === "assistant");
  assert.deepEqual(
    assistants.map((entry) => textOf(entry)),
    ["Thinking about the task.", "Answering the Operator.", "Still thinking.", "Really thinking.", "Submitting."],
  );
  const opening = assistants[0] as (typeof entries)[number];
  const answer = assistants[1] as (typeof entries)[number];
  assert.ok(delivery > opening.seq, "the human message comes after the opening task turn");
  assert.ok(delivery < answer.seq, "and before the worker's next turn");
  const nudges = entries.filter((entry) => entry.purpose === "nudge");
  assert.equal(nudges.length, 3, "three nudges: the human turn is not counted as one, and MAX_NUDGES is untouched");
  assert.ok(delivery < (nudges[0] as (typeof entries)[number]).seq, "the human message comes before any nudge");
  assert.deepEqual(
    entries.filter((entry) => entry.role === "user").map((entry) => entry.purpose),
    ["task", "human", "nudge", "nudge", "nudge"],
    "the user messages of the worker's phase, in order",
  );
  const listed = await getJson(`${daemon.url}/api/sessions/${sessionId}/agents/worker/messages`, daemon.token);
  assert.notEqual((listed.body as { messages: HumanMessage[] }).messages[0]?.deliveredAt, null);

  // A terminal aborted Session takes no message either: 409 invalid_state.
  const abortedId = await launch(daemon, { autoApproveFinal: true });
  await waitForStatus(daemon, abortedId, ["worker_working"]);
  const aborted = await postJson(`${daemon.url}/api/sessions/${abortedId}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  assert.equal(sessionOf(aborted.body).status, "aborted");
  const refused = await postJson(
    `${daemon.url}/api/sessions/${abortedId}/agents/worker/messages`,
    daemon.token,
    { text: "too late" },
  );
  assert.equal(refused.status, 409);
  const error = (refused.body as ApiError).error;
  assert.equal(error.code, "invalid_state");
  assert.match(error.message, /aborted/);
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${abortedId}`), []);
});
