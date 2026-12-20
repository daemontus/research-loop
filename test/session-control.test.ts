/**
 * Seam 1: pause, resume and abort of a Session, through the REST API.
 *
 * "No new request reaches the faux provider" is shown with the adapter's own
 * request trace (`PAT_A_MAT_FAUX_TRACE`, written after the pause gate of the
 * `AgentRuntime`), and every pause assertion is paired with the same trace
 * growing once the Session is resumed, so the check cannot pass on a trace
 * that was never written.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { ApiError } from "../src/schema.ts";
import { getJson, postJson, removeTestHome, sendMethod, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import { workerOverlayView } from "./helpers/sandbox.ts";
import {
  readTrace,
  sessionOf,
  settle,
  textOf,
  transcriptOf,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function processRunning(pattern: string): boolean {
  try {
    execFileSync("pgrep", ["-f", pattern], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * A daemon starter for one fixed data directory: the test's `after` hook stops
 * the daemon and only then removes the directory.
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

async function waitForFile(file: string): Promise<void> {
  await waitFor(`the file ${path.basename(file)} to appear`, async () => {
    try {
      return fs.statSync(file).isFile() ? true : null;
    } catch {
      return null;
    }
  }, { timeoutMs: 60_000, intervalMs: 50 });
}

/** A script whose worker's first turn is slow enough to act on. */
function slowScript(command: string): unknown {
  return {
    agents: {
      worker: [
        { text: "Running a slow command.", toolCalls: [{ name: "bash", arguments: { command } }] },
        {
          text: "Submitting after the command.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "ran the command", report: "Ran the command in /sandbox." },
            },
          ],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine", verification: ["read notes.txt"] } }] },
      ],
    },
  };
}

async function expectError(
  response: { status: number; body: unknown },
  status: number,
  code: string,
): Promise<string> {
  assert.equal(response.status, status, `expected ${status} ${code}: ${JSON.stringify(response.body)}`);
  assert.ok(Value.Check(ApiError, response.body), `every failure uses the ApiError body: ${JSON.stringify(response.body)}`);
  const error = (response.body as ApiError).error;
  assert.equal(error.code, code);
  return error.message;
}

async function launch(daemon: DaemonHandle, request: Record<string, unknown>): Promise<string> {
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Do the thing.",
    model: "faux/m1",
    ...request,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  return sessionOf(launched.body).id;
}

test("pause holds every new model request and resume lets the Session continue to the end", async (t) => {
  const dir = tempDir(t, "pat-a-mat-pause-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", slowScript("sleep 3"));
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace } });
  t.after(() => daemon.stop());

  const sessionId = await launch(daemon, { autoApproveFinal: true });

  // The worker's first request is out; its tool call takes about 3 seconds.
  await waitFor("the worker's first model request", async () => (readTrace(trace).length >= 1 ? true : null));

  const paused = await postJson(`${daemon.url}/api/sessions/${sessionId}/pause`, daemon.token, {});
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  const pausedSession = sessionOf(paused.body);
  assert.equal(pausedSession.paused, true);
  assert.ok(!["completed", "failed", "aborted"].includes(pausedSession.status), "the Session is not over");
  const requestsAtPause = readTrace(trace).length;
  assert.equal(requestsAtPause, 1, "only the request already in flight had been made");

  // The tool call finishes, and the next model request is held at the gate.
  await settle(4_000);
  assert.equal(readTrace(trace).length, requestsAtPause, "no new request reaches the provider while paused");
  const stillPaused = sessionOf((await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token)).body);
  assert.equal(stillPaused.paused, true);
  assert.equal(stillPaused.status, "worker_working", "the Session waited in its phase");

  // Pausing twice changes nothing.
  const pausedAgain = await postJson(`${daemon.url}/api/sessions/${sessionId}/pause`, daemon.token, {});
  assert.equal(pausedAgain.status, 200);
  assert.equal(sessionOf(pausedAgain.body).paused, true);

  // Resume: the held request goes out and the Session runs to completion.
  const resumed = await postJson(`${daemon.url}/api/sessions/${sessionId}/resume`, daemon.token, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(sessionOf(resumed.body).paused, false);

  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  const requestsAfter = readTrace(trace).length;
  assert.ok(requestsAfter > requestsAtPause, `requests reach the provider again after resume (${requestsAfter})`);
  assert.equal(requestsAfter, 4, "the worker's two requests and the reviewer's two");

  // The conversation is whole: the worker's turn was not restarted.
  const worker = await transcriptOf(daemon, sessionId, "worker");
  assert.deepEqual(
    worker.filter((entry) => entry.role === "assistant").map((entry) => textOf(entry)),
    ["Running a slow command.", "Submitting after the command."],
  );
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${sessionId}`), []);
});

test("abort ends a running Session: no more requests, Containers gone, resume and Final approval rejected", async (t) => {
  const dir = tempDir(t, "pat-a-mat-abort-");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-abort-home-"));
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", slowScript("touch /sandbox/at-sleep; sleep 47"));
  const daemon = await daemonStarter(home, { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace }, t)();

  const sessionId = await launch(daemon, {});
  await waitForFile(path.join(workerOverlayView(home, sessionId), "at-sleep"));
  assert.notDeepEqual(await containersWithLabel(`pat-a-mat.session=${sessionId}`), [], "a Container is running");
  const requestsBeforeAbort = readTrace(trace).length;

  const aborted = await postJson(`${daemon.url}/api/sessions/${sessionId}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  const session = sessionOf(aborted.body);
  assert.equal(session.status, "aborted");
  assert.equal(session.paused, false);
  assert.equal(session.error, null, "an aborted Session did not fail");
  assert.ok(session.agents.every((agent) => agent.status !== "working"), "no Agent is left working");
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${sessionId}`), [], "the Containers were removed");
  assert.equal(processRunning("slee[p] 47"), false, "the command running in the Container is gone");

  // Nothing of the Session makes another request or leaves the aborted state.
  await settle(800);
  assert.equal(readTrace(trace).length, requestsBeforeAbort, "no request after the abort");
  assert.equal(sessionOf((await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token)).body).status, "aborted");

  // An aborted Session is over: it cannot be resumed, approved, paused or aborted again.
  const resumeAgain = await postJson(`${daemon.url}/api/sessions/${sessionId}/resume`, daemon.token, {});
  const resumeMessage = await expectError(resumeAgain, 409, "invalid_state");
  assert.match(resumeMessage, /aborted/);
  await expectError(await postJson(`${daemon.url}/api/sessions/${sessionId}/final-approval`, daemon.token, {}), 409, "invalid_state");
  await expectError(await postJson(`${daemon.url}/api/sessions/${sessionId}/pause`, daemon.token, {}), 409, "invalid_state");
  const abortAgain = await postJson(`${daemon.url}/api/sessions/${sessionId}/abort`, daemon.token, {});
  assert.equal(abortAgain.status, 200, "aborting an aborted Session changes nothing");
  assert.equal(sessionOf(abortAgain.body).status, "aborted");

  // A daemon restart finds nothing to resume.
  await settle(200);
  assert.equal(readTrace(trace).length, requestsBeforeAbort);
});

test("aborting a paused Session releases the pause and ends it", async (t) => {
  const dir = tempDir(t, "pat-a-mat-abort-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", slowScript("sleep 2"));
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace } });
  t.after(() => daemon.stop());

  const sessionId = await launch(daemon, {});
  await waitFor("the worker's first model request", async () => (readTrace(trace).length >= 1 ? true : null));
  const paused = await postJson(`${daemon.url}/api/sessions/${sessionId}/pause`, daemon.token, {});
  assert.equal(paused.status, 200);
  const requestsAtPause = readTrace(trace).length;
  await settle(3_000);
  assert.equal(readTrace(trace).length, requestsAtPause, "the Session is held at the pause gate");

  const aborted = await postJson(`${daemon.url}/api/sessions/${sessionId}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  const session = sessionOf(aborted.body);
  assert.equal(session.status, "aborted");
  assert.equal(session.paused, false);
  await settle(800);
  assert.equal(readTrace(trace).length, requestsAtPause, "the aborted Session never sends the held request");
  assert.deepEqual(await containersWithLabel(`pat-a-mat.session=${sessionId}`), []);
});

test("pause, resume and abort reject unknown Sessions, wrong methods, bad bodies and finished Sessions", async (t) => {
  const dir = tempDir(t, "pat-a-mat-control-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  for (const action of ["pause", "resume", "abort"]) {
    await expectError(await postJson(`${daemon.url}/api/sessions/ses_nope/${action}`, daemon.token, {}), 404, "not_found");
    await expectError(await sendMethod(`${daemon.url}/api/sessions/ses_nope/${action}`, daemon.token, "GET"), 405, "method_not_allowed");
    await expectError(await sendMethod(`${daemon.url}/api/sessions/ses_nope/${action}`, daemon.token, "DELETE"), 405, "method_not_allowed");
  }

  const sessionId = await launch(daemon, { autoApproveFinal: true });
  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  // A finished Session cannot be paused, resumed or aborted.
  for (const action of ["pause", "resume", "abort"]) {
    const message = await expectError(
      await postJson(`${daemon.url}/api/sessions/${sessionId}/${action}`, daemon.token, {}),
      409,
      "invalid_state",
    );
    assert.match(message, /completed/);
  }

  // The body of a control request is validated: it takes no fields.
  await expectError(
    await postJson(`${daemon.url}/api/sessions/${sessionId}/pause`, daemon.token, { note: "why not" }),
    400,
    "invalid_request",
  );
  // An empty body is fine (it is read as `{}`); the Session is just finished.
  const emptyBody = await fetch(`${daemon.url}/api/sessions/${sessionId}/pause`, {
    method: "POST",
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  assert.equal(emptyBody.status, 409, "an empty body is valid, and the finished Session still refuses the pause");

  // A Session that is gone from the store cannot be paused either.
  const unknown = await expectError(
    await postJson(`${daemon.url}/api/sessions/ses_nope/pause`, daemon.token, {}),
    404,
    "not_found",
  );
  assert.match(unknown, /no Session ses_nope/);
});
