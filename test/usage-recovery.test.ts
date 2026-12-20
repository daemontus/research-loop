/**
 * Usage records survive a crash without ever double-counting a request
 * (ticket 13).
 *
 * A usage record is written when a model response is finalized, keyed by the
 * transcript entry that response became (`transcript:<entry id>`). A recovered
 * Agent replays its transcript from history and does not record those messages
 * again, and the insert would ignore a repeated key in any case. These two
 * tests crash the daemon with SIGKILL mid-Session and check the totals after
 * the Session completes:
 *
 * 1. the crash lands while a tool call is running: the assistant message (and
 *    so its usage record) is already on disk, and the recovered Session must
 *    not count it twice;
 * 2. the crash lands while a model request is in flight, before any response:
 *    the recovered Session makes that request again, and only the attempt that
 *    answered is counted.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolvePaths } from "../src/daemon/paths.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import type { UsageReport } from "../src/schema.ts";
import { getJson, postJson, putJson, removeTestHome, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { readTrace, sessionOf, transcriptOf, waitForStatus, writeScript } from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function homeDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-usage-home-"));
}

/** A daemon starter for one data directory: the last handle is stopped and the directory removed in `after`. */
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

async function setPrice(daemon: DaemonHandle, cost: Record<string, number>): Promise<void> {
  const response = await putJson(`${daemon.url}/api/providers/faux/models/m1`, daemon.token, { cost });
  assert.equal(response.status, 200, `set price: ${JSON.stringify(response.body)}`);
}

async function launch(daemon: DaemonHandle, prompt: string): Promise<string> {
  const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt,
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(response.status, 201, `launch: ${JSON.stringify(response.body)}`);
  return sessionOf(response.body).id;
}

async function usageOf(daemon: DaemonHandle): Promise<UsageReport> {
  const { status, body } = await getJson(`${daemon.url}/api/usage`, daemon.token);
  assert.equal(status, 200, `usage: ${JSON.stringify(body)}`);
  return body as UsageReport;
}

/** The usage records the daemon wrote, read straight from its store. */
function recordsOf(daemon: DaemonHandle): ReturnType<FactoryStore["listUsageRecords"]> {
  const store = new FactoryStore(resolvePaths(daemon.home).database);
  try {
    return store.listUsageRecords();
  } finally {
    store.close();
  }
}

test("a crash while a tool call runs does not count that request's usage twice when the Session recovers", async (t) => {
  const dir = tempDir(t, "pat-a-mat-usage-recovery-");
  const home = homeDir();
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Running a slow command.",
          // 100*1 + 10*1 = 110 µUSD at the price below.
          usage: { input: 100, output: 10 },
          toolCalls: [{ name: "bash", arguments: { command: "sleep 3; echo finished" } }],
        },
        {
          text: "Finished after the restart.",
          // 200*1 + 20*1 = 220 µUSD.
          usage: { input: 200, output: 20 },
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "finished", report: "Finished after the restart.", artifacts: [] },
            },
          ],
        },
      ],
      reviewer: [
        {
          text: "Accepted.",
          // 50*1 + 5*1 = 55 µUSD.
          usage: { input: 50, output: 5 },
          toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }],
        },
      ],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace };
  const start = daemonStarter(home, env, t);
  let daemon = await start();
  // A price of exactly 1 per million tokens for both input and output: the
  // cost of a request is then its token count in micro-USD, which makes the
  // expected totals easy to read.
  await setPrice(daemon, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });

  const sessionId = await launch(daemon, "Run a slow command and finish.");

  // The worker's first turn is recorded and its tool call is running: the
  // usage record of that request is on disk already.
  await waitFor(
    "the worker's first assistant entry",
    async () => {
      const entries = await transcriptOf(daemon, sessionId, "worker");
      return entries.some((entry) => entry.role === "assistant") ? true : null;
    },
    { timeoutMs: 60_000, intervalMs: 50 },
  );
  assert.equal(recordsOf(daemon).length, 1, "one request, one usage record, before the crash");
  assert.equal(readTrace(trace).length, 1);

  // Forced close while the tool runs.
  await daemon.crash();
  daemon = await start();

  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"], 90_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  // Three requests, three records: the request that was already recorded
  // before the crash was not counted again.
  const records = recordsOf(daemon);
  assert.equal(records.length, 3, `one record per request: ${JSON.stringify(records.map((r) => r.requestKey))}`);
  assert.equal(new Set(records.map((record) => record.requestKey)).size, 3);
  assert.deepEqual(
    records.map((record) => [record.slot, record.tokensInput, record.tokensOutput, record.costMicros]),
    [
      ["worker", 100, 10, 110],
      ["worker", 200, 20, 220],
      ["reviewer", 50, 5, 55],
    ],
  );

  const worker = finished.agents.find((agent) => agent.slot === "worker");
  const reviewer = finished.agents.find((agent) => agent.slot === "reviewer");
  assert.deepEqual(worker?.usage, {
    requests: 2,
    unpricedRequests: 0,
    tokens: { input: 300, output: 30, cacheRead: 0, cacheWrite: 0, total: 330 },
    costMicros: 330,
  });
  assert.deepEqual(reviewer?.usage, {
    requests: 1,
    unpricedRequests: 0,
    tokens: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0, total: 55 },
    costMicros: 55,
  });
  assert.deepEqual(finished.usage, {
    requests: 3,
    unpricedRequests: 0,
    tokens: { input: 350, output: 35, cacheRead: 0, cacheWrite: 0, total: 385 },
    costMicros: 385,
  });
  const report = await usageOf(daemon);
  assert.deepEqual(report.totals, finished.usage);
  assert.equal(report.totals.costMicros, 385, "no request was counted twice");

  // A restart of a finished Session records nothing more.
  await daemon.crash();
  daemon = await start();
  assert.equal(sessionOf((await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token)).body).status, "completed");
  assert.equal(recordsOf(daemon).length, 3, "the replayed Session added no usage record");
  assert.equal((await usageOf(daemon)).totals.costMicros, 385);
});

test("a crash while a model request is in flight counts only the attempt that answered", async (t) => {
  const dir = tempDir(t, "pat-a-mat-usage-inflight-");
  const home = homeDir();
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "A slow first answer.",
          delayMs: 1_200,
          usage: { input: 1000, output: 100 },
          toolCalls: [
            { name: "submit_result", arguments: { summary: "done", report: "Done after the restart.", artifacts: [] } },
          ],
        },
      ],
      reviewer: [
        {
          text: "Accepted.",
          usage: { input: 10, output: 1 },
          toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }],
        },
      ],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace };
  const start = daemonStarter(home, env, t);
  let daemon = await start();
  await setPrice(daemon, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });

  const sessionId = await launch(daemon, "Answer slowly.");

  // The request has gone out and the answer is still 1.2 s away.
  await waitFor("the worker's first model request", async () => (readTrace(trace).length >= 1 ? true : null), {
    timeoutMs: 60_000,
    intervalMs: 20,
  });
  assert.equal(recordsOf(daemon).length, 0, "a request in flight has no usage record yet");
  await daemon.crash();

  // The recovered Session continues the conversation: the request is made
  // again, and this time it answers.
  daemon = await start();
  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"], 90_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);

  const records = recordsOf(daemon);
  assert.deepEqual(
    records.map((record) => [record.slot, record.tokensInput, record.tokensOutput, record.costMicros]),
    [
      ["worker", 1000, 100, 1100],
      ["reviewer", 10, 1, 11],
    ],
    "one record per answered request: the interrupted attempt left none",
  );
  assert.deepEqual(finished.usage, {
    requests: 2,
    unpricedRequests: 0,
    tokens: { input: 1010, output: 101, cacheRead: 0, cacheWrite: 0, total: 1111 },
    costMicros: 1111,
  });
});
