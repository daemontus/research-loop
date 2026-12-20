/**
 * Usage and cost, end to end (ticket 13): a real daemon, a real one-shot
 * Session on the faux Provider, and the usage records it leaves behind.
 *
 * The faux script says exactly how many tokens each turn reports, so every
 * total and every cost below is a number worked out by hand:
 *
 *   price of faux/m1 (set through the API):  input $3, output $15,
 *                                            cache read $0.30, cache write $3.75 per million tokens
 *   worker   request 1: 1000 in, 200 out, 400 cache read, 40 cache write
 *                       = 1000*3 + 200*15 + 400*0.3 + 40*3.75 = 3000+3000+120+150 = 6270 µUSD
 *   worker   request 2: 2000 in, 500 out  = 6000 + 7500 = 13500 µUSD
 *   reviewer request 1:  500 in, 100 out  = 1500 + 1500 =  3000 µUSD
 *   worker total   19770 µUSD, reviewer total 3000 µUSD, Session total 22770 µUSD
 *
 * (µUSD = micro-USD, one millionth of a US dollar. The records are the source
 * of truth for the rollups; the assertions read them back from the store as
 * well as from the API.)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { resolvePaths } from "../src/daemon/paths.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { UsageReport as UsageReportSchema, type UsageReport, type UsageTotals } from "../src/schema.ts";
import { getJson, postJson, putJson, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { readTraceEvents, sessionOf, waitForStatus, writeScript } from "./helpers/session.ts";

/** $3 in, $15 out, $0.30 cache read, $3.75 cache write per million tokens. */
const PRICE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Price one model of one Provider through the API, as the Operator would. */
async function setPrice(
  daemon: DaemonHandle,
  modelId: string,
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number } | null,
  provider = "faux",
): Promise<void> {
  const response = await putJson(
    `${daemon.url}/api/providers/${provider}/models/${encodeURIComponent(modelId)}`,
    daemon.token,
    { cost },
  );
  assert.equal(response.status, 200, `set price: ${JSON.stringify(response.body)}`);
}

/** Launch one one-shot Session on `faux/m1` and return its id. */
async function launch(daemon: DaemonHandle, prompt: string): Promise<string> {
  const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt,
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(response.status, 201, `launch: ${JSON.stringify(response.body)}`);
  return sessionOf(response.body).id;
}

/** `GET /api/usage`, checked against the shared schema. */
async function usageOf(daemon: DaemonHandle): Promise<UsageReport> {
  const { status, body } = await getJson(`${daemon.url}/api/usage`, daemon.token);
  assert.equal(status, 200, `usage: ${JSON.stringify(body)}`);
  assert.ok(Value.Check(UsageReportSchema, body), `the usage report matches the schema: ${JSON.stringify(body)}`);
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

/** Tokens of one rollup, as a tuple. */
function tokens(totals: UsageTotals): [number, number, number, number, number] {
  return [
    totals.tokens.input,
    totals.tokens.output,
    totals.tokens.cacheRead,
    totals.tokens.cacheWrite,
    totals.tokens.total,
  ];
}

test("faux requests with known usage give the exact per-Agent, per-Session, per-Provider and per-day totals and costs", async (t) => {
  const dir = tempDir(t, "pat-a-mat-usage-e2e-");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Writing the notes.",
          usage: { input: 1000, output: 200, cacheRead: 400, cacheWrite: 40 },
          toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "hello\n" } }],
        },
        {
          text: "Done.",
          usage: { input: 2000, output: 500 },
          toolCalls: [
            { name: "submit_result", arguments: { summary: "wrote notes.txt", report: "Wrote notes.txt.", artifacts: [] } },
          ],
        },
      ],
      reviewer: [
        {
          text: "Looks right.",
          usage: { input: 500, output: 100 },
          toolCalls: [{ name: "accept_result", arguments: { feedback: "looks right", verification: [] } }],
        },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  // No price yet: every request is unpriced, and the report says so.
  await setPrice(daemon, "m1", PRICE);
  const sessionId = await launch(daemon, "Write notes.txt with a greeting.");
  await waitForStatus(daemon, sessionId, ["completed"]);

  // -- the Session and its Agents ----------------------------------------
  const { status, body } = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
  assert.equal(status, 200);
  const session = sessionOf(body);
  const worker = session.agents.find((agent) => agent.slot === "worker");
  const reviewer = session.agents.find((agent) => agent.slot === "reviewer");
  assert.ok(worker !== undefined && reviewer !== undefined, "the Session has its worker and its reviewer");

  assert.deepEqual(worker.usage, {
    requests: 2,
    unpricedRequests: 0,
    tokens: { input: 3000, output: 700, cacheRead: 400, cacheWrite: 40, total: 4140 },
    costMicros: 19_770,
  });
  assert.deepEqual(reviewer.usage, {
    requests: 1,
    unpricedRequests: 0,
    tokens: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600 },
    costMicros: 3000,
  });
  assert.deepEqual(session.usage, {
    requests: 3,
    unpricedRequests: 0,
    tokens: { input: 3500, output: 800, cacheRead: 400, cacheWrite: 40, total: 4740 },
    costMicros: 22_770,
  });

  // The Session list reports the same totals.
  const list = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  const listed = (list.body as { sessions: unknown[] }).sessions.map(sessionOf);
  assert.deepEqual(listed.find((entry) => entry.id === sessionId)?.usage, session.usage);

  // -- the usage report ---------------------------------------------------
  const report = await usageOf(daemon);
  assert.deepEqual(report.totals, session.usage, "the report's totals are the Session's totals");
  assert.deepEqual(report.byProvider, [
    {
      providerId: "faux",
      requests: 3,
      unpricedRequests: 0,
      tokens: { input: 3500, output: 800, cacheRead: 400, cacheWrite: 40, total: 4740 },
      costMicros: 22_770,
    },
  ]);
  // Every request was made today (UTC): one day, holding everything.
  assert.equal(report.byDay.length, 1, `one UTC day: ${JSON.stringify(report.byDay)}`);
  assert.equal(report.byDay[0]?.day, new Date().toISOString().slice(0, 10));
  const today = report.byDay[0];
  assert.ok(today !== undefined);
  assert.deepEqual(tokens(today), [3500, 800, 400, 40, 4740]);
  assert.equal(today.costMicros, 22_770);
  assert.equal(today.requests, 3);

  assert.deepEqual(report.bySession, [{ sessionId, ...session.usage }]);
  assert.deepEqual(
    report.byAgent.map((entry) => [entry.sessionId, entry.slot, entry.requests, entry.costMicros]),
    [
      [sessionId, "reviewer", 1, 3000],
      [sessionId, "worker", 2, 19_770],
    ],
  );

  // -- the records themselves --------------------------------------------
  const records = recordsOf(daemon);
  assert.equal(records.length, 3, "exactly one record per model request");
  assert.equal(new Set(records.map((record) => record.requestKey)).size, 3, "each keyed by its transcript entry");
  assert.ok(records.every((record) => record.requestKey.startsWith("transcript:")));
  assert.ok(records.every((record) => record.sessionId === sessionId && record.providerId === "faux"));
  const workerRecords = records.filter((record) => record.slot === "worker");
  assert.deepEqual(
    workerRecords.map((record) => [record.tokensInput, record.tokensOutput, record.tokensCacheRead, record.tokensCacheWrite]),
    [
      [1000, 200, 400, 40],
      [2000, 500, 0, 0],
    ],
  );
  assert.deepEqual(
    workerRecords.map((record) => record.costMicros),
    [6270, 13_500],
  );
  assert.deepEqual(workerRecords[0]?.price, PRICE, "each record keeps the price applied to it");
  assert.ok(records.every((record) => record.day === today.day), "each record carries its UTC day");
});

test("a price edit affects later estimates only: the recorded rows and totals keep the price of their day", async (t) => {
  const dir = tempDir(t, "pat-a-mat-usage-price-");
  // Two requests per Session, one per Agent, both control tools (no Container
  // is started: the script never calls a tool that has to run in one).
  const submit = { name: "submit_result", arguments: { summary: "done", report: "Done.", artifacts: [] } };
  const accept = { name: "accept_result", arguments: { feedback: "ok", verification: [] } };
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ text: "Done.", usage: { input: 1000, output: 100 }, toolCalls: [submit] }],
      reviewer: [{ text: "Accepted.", usage: { input: 200, output: 10 }, toolCalls: [accept] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  // 1. No price at all: the requests are unpriced — tokens counted, no cost.
  const unpriced = await launch(daemon, "Session on an unpriced model");
  await waitForStatus(daemon, unpriced, ["completed"]);
  const first = sessionOf((await getJson(`${daemon.url}/api/sessions/${unpriced}`, daemon.token)).body);
  assert.deepEqual(first.usage, {
    requests: 2,
    unpricedRequests: 2,
    tokens: { input: 1200, output: 110, cacheRead: 0, cacheWrite: 0, total: 1310 },
    costMicros: 0,
  });
  const firstRecords = recordsOf(daemon);
  assert.equal(firstRecords.length, 2);
  assert.ok(firstRecords.every((record) => record.price === null && record.costMicros === null));

  // 2. The Operator enters a price: later requests are priced, the old ones stay unpriced.
  await setPrice(daemon, "m1", PRICE);
  const priced = await launch(daemon, "Session at price A");
  await waitForStatus(daemon, priced, ["completed"]);
  // worker 1000*3 + 100*15 = 4500; reviewer 200*3 + 10*15 = 750.
  const second = sessionOf((await getJson(`${daemon.url}/api/sessions/${priced}`, daemon.token)).body);
  assert.deepEqual(second.usage, {
    requests: 2,
    unpricedRequests: 0,
    tokens: { input: 1200, output: 110, cacheRead: 0, cacheWrite: 0, total: 1310 },
    costMicros: 5250,
  });
  const oldSession = sessionOf((await getJson(`${daemon.url}/api/sessions/${unpriced}`, daemon.token)).body);
  assert.deepEqual(oldSession.usage, first.usage, "the earlier Session's estimate did not change");

  // 3. The price doubles: only the requests made after the edit use it.
  const doubled = {
    input: PRICE.input * 2,
    output: PRICE.output * 2,
    cacheRead: PRICE.cacheRead * 2,
    cacheWrite: PRICE.cacheWrite * 2,
  };
  await setPrice(daemon, "m1", doubled);
  const later = await launch(daemon, "Session at price 2A");
  await waitForStatus(daemon, later, ["completed"]);
  const third = sessionOf((await getJson(`${daemon.url}/api/sessions/${later}`, daemon.token)).body);
  assert.equal(third.usage.costMicros, 10_500, "the same tokens at twice the price cost twice as much");
  assert.deepEqual(third.usage, {
    requests: 2,
    unpricedRequests: 0,
    tokens: { input: 1200, output: 110, cacheRead: 0, cacheWrite: 0, total: 1310 },
    costMicros: 10_500,
  });

  // The totals are sums of the rows as they were recorded: 0 + 5250 + 10500.
  const report = await usageOf(daemon);
  assert.equal(report.totals.requests, 6);
  assert.equal(report.totals.unpricedRequests, 2);
  assert.equal(report.totals.costMicros, 15_750);
  assert.deepEqual(
    report.bySession.map((entry) => [entry.sessionId, entry.costMicros, entry.unpricedRequests]),
    [
      [unpriced, 0, 2],
      [priced, 5250, 0],
      [later, 10_500, 0],
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );

  // The stored rows keep the price that applied when they were recorded.
  const records = recordsOf(daemon);
  assert.equal(records.length, 6);
  const bySession = (sessionId: string): typeof records => records.filter((record) => record.sessionId === sessionId);
  assert.ok(bySession(unpriced).every((record) => record.price === null && record.costMicros === null));
  assert.ok(bySession(priced).every((record) => record.costMicros !== null && record.price !== null));
  assert.deepEqual(
    bySession(priced).map((record) => record.price),
    [PRICE, PRICE],
  );
  assert.deepEqual(
    bySession(later).map((record) => record.price),
    [doubled, doubled],
    "the later records hold the price after the edit",
  );
  assert.deepEqual(
    bySession(priced).map((record) => record.costMicros),
    [4500, 750],
  );
});

test("a failed attempt that reports no usage adds no record; the retry that answered adds one", async (t) => {
  const dir = tempDir(t, "pat-a-mat-usage-retry-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { stopReason: "error", errorMessage: "HTTP 429 Too Many Requests" },
        {
          text: "Done on the retry.",
          usage: { input: 500, output: 50 },
          toolCalls: [
            { name: "submit_result", arguments: { summary: "done", report: "Done after a retry.", artifacts: [] } },
          ],
        },
      ],
      reviewer: [
        {
          text: "Accepted.",
          usage: { input: 100, output: 10 },
          toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }],
        },
      ],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());
  await setPrice(daemon, "m1", PRICE);
  // Retry a throttled request, as the Operator can through the limits API.
  const limits = await putJson(`${daemon.url}/api/providers/faux/limits`, daemon.token, {
    throttle: { baseMs: 5, maxMs: 20, maxRetries: 2, jitter: 0 },
  });
  assert.equal(limits.status, 200, JSON.stringify(limits.body));

  const sessionId = await launch(daemon, "Hit the throttle, then finish.");
  const session = await waitForStatus(daemon, sessionId, ["completed"]);
  // Two requests answered (the worker's retry and the reviewer's), not three:
  // the throttled attempt reported no tokens, so it left no usage record.
  assert.deepEqual(session.usage, {
    requests: 2,
    unpricedRequests: 0,
    tokens: { input: 600, output: 60, cacheRead: 0, cacheWrite: 0, total: 660 },
    costMicros: 500 * 3 + 50 * 15 + 100 * 3 + 10 * 15,
  });
  const records = recordsOf(daemon);
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((record) => [record.slot, record.tokensInput, record.tokensOutput]),
    [
      ["worker", 500, 50],
      ["reviewer", 100, 10],
    ],
  );
  // The request trace shows three attempts were made: the throttled one,
  // its retry, and the reviewer's request.
  const ends = readTraceEvents(trace).filter((line) => line.kind === "end");
  assert.deepEqual(
    ends.map((line) => [line.slot, line.stopReason]),
    [
      ["worker", "error"],
      ["worker", "toolUse"],
      ["reviewer", "toolUse"],
    ],
    "the failed attempt really went out, and the retry answered",
  );
});

test("GET /api/usage needs the token and has no other routes", async (t) => {
  const dir = tempDir(t, "pat-a-mat-usage-api-");
  const scriptFile = writeScript(dir, "faux-script.json", { agents: { worker: [], reviewer: [] } });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());

  const anonymous = await getJson(`${daemon.url}/api/usage`);
  assert.equal(anonymous.status, 401);
  const report = await usageOf(daemon);
  assert.deepEqual(report, {
    totals: { requests: 0, unpricedRequests: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, costMicros: 0 },
    byDay: [],
    byProvider: [],
    bySession: [],
    byAgent: [],
  });
  const posted = await postJson(`${daemon.url}/api/usage`, daemon.token, {});
  assert.equal(posted.status, 405);
  const nested = await getJson(`${daemon.url}/api/usage/today`, daemon.token);
  assert.equal(nested.status, 404);
  // Wait for nothing: this test only reads the empty report.
  await waitFor("the report to stay empty", async () => ((await usageOf(daemon)).totals.requests === 0 ? true : null));
});
