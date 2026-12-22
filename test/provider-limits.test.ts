/**
 * Seam 1: Provider limits end to end. A real daemon, real rootless Podman
 * Containers per Agent, and the faux Provider — the only Provider whose
 * requests ever happen in this suite. The limits are set through the API, on
 * the built-in faux Provider, exactly as an Operator would set them.
 *
 * Every assertion about what was in flight is read off `PAT_A_MAT_FAUX_TRACE`,
 * which holds a start and an end line per request (see
 * `docs/v2/api.md` → "The request trace"); every assertion about the visible
 * state is read off the REST API.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { Provider as ProviderSchema, type Provider } from "../src/schema.ts";
import { getJson, postJson, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import {
  maxInFlight,
  readTrace,
  readTraceEvents,
  sessionOf,
  settle,
  traceSpans,
  transcriptOf,
  waitForStatus,
  writeScript,
  type TraceSpan,
} from "./helpers/session.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Set the faux Provider's limits through the API. */
async function setLimits(
  daemon: DaemonHandle,
  limits: Record<string, unknown>,
  provider = "faux",
): Promise<Provider> {
  const response = await fetch(`${daemon.url}/api/providers/${provider}/limits`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${daemon.token}` },
    body: JSON.stringify(limits),
  });
  assert.equal(response.status, 200, `limits: ${await response.clone().text()}`);
  const body = (await response.json()) as unknown;
  assert.ok(Value.Check(ProviderSchema, body), "the Provider matches the shared schema");
  return body as Provider;
}

/** Launch a Session straight onto the faux Provider and return its id. */
async function launch(daemon: DaemonHandle, prompt: string): Promise<string> {
  const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt,
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(response.status, 201, `launch: ${JSON.stringify(response.body)}`);
  return sessionOf(response.body).id;
}

/** Every Agent of a Session, with its status. */
async function agentsOf(daemon: DaemonHandle, sessionId: string): Promise<Array<{ slot: string; status: string }>> {
  const { body } = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
  return sessionOf(body).agents.map((agent) => ({ slot: agent.slot, status: agent.status }));
}

/** Poll until an Agent of a Session reports `queued`, and return which one. */
async function waitForQueued(daemon: DaemonHandle, sessionId: string, timeoutMs = 120_000): Promise<string> {
  return await waitFor(
    `an Agent of ${sessionId} to be queued`,
    async () => {
      const agents = await agentsOf(daemon, sessionId);
      return agents.find((agent) => agent.status === "queued")?.slot ?? null;
    },
    { timeoutMs, intervalMs: 40 },
  );
}

/** Poll until an Agent of any of these Sessions reports `queued`. */
async function waitForAnyQueued(daemon: DaemonHandle, sessionIds: string[], timeoutMs = 120_000): Promise<string> {
  return await waitFor(
    `an Agent of ${sessionIds.join(" or ")} to be queued`,
    async () => {
      for (const sessionId of sessionIds) {
        const agents = await agentsOf(daemon, sessionId);
        const queued = agents.find((agent) => agent.status === "queued");
        if (queued !== undefined) return queued.slot;
      }
      return null;
    },
    { timeoutMs, intervalMs: 40 },
  );
}

/** A worker turn that submits a result, answering after `delayMs`. */
function slowSubmit(delayMs: number): Record<string, unknown> {
  return {
    text: "Working…",
    delayMs,
    toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Did the work." } }],
  };
}

const ACCEPT = { toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted", verification: [] } }] };

test("with a concurrency limit of 1, two Sessions never overlap and the waiting Agent reports queued", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    // The slow turn is the window in which the second Session must queue: it
    // is generous (ticket 09) because a loaded host can take most of a second
    // to launch a Session and reach its first request. No assertion depends on
    // the exact value (the span check below only needs 400 ms or more).
    agents: { worker: [slowSubmit(1500)], reviewer: [ACCEPT] },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  const limited = await setLimits(daemon, { concurrency: 1 });
  assert.equal(limited.limits.concurrency, 1);

  const first = await launch(daemon, "the first Session");
  await waitFor("the first Session's worker to be in flight", async () =>
    readTraceEvents(trace).some((line) => line.kind === "request" && line.slot === "worker") ? true : null,
  );
  const second = await launch(daemon, "the second Session");

  // The second Session cannot get the only slot: its Agent says so.
  const queuedSlot = await waitForQueued(daemon, second);
  assert.ok(["worker", "reviewer"].includes(queuedSlot), `a queued Agent: ${queuedSlot}`);

  const firstSession = await waitForStatus(daemon, first, ["completed", "failed"]);
  const secondSession = await waitForStatus(daemon, second, ["completed", "failed"]);
  assert.equal(firstSession.status, "completed", `the first Session: ${firstSession.error ?? ""}`);
  assert.equal(secondSession.status, "completed", `the second Session: ${secondSession.error ?? ""}`);

  // Both Sessions really ran: four requests reached the Provider (two rounds each).
  const spans = traceSpans(trace);
  assert.equal(spans.length, 4, `every request has a span: ${JSON.stringify(spans, null, 1)}`);
  assert.ok(
    spans.every((span) => span.end !== null),
    "every request settled, so nothing was left in flight",
  );
  assert.equal(maxInFlight(spans), 1, "at most one request was in flight at any time");
  assert.ok(
    spans.some((span) => (span.durationMs ?? 0) >= 400),
    "the slow turn really took its time, so the limit had something to serialise",
  );
  // The two Sessions' workers both ran, one after the other.
  const workerSpans = spans.filter((span) => span.slot === "worker");
  assert.equal(workerSpans.length, 2);
  const [one, two] = workerSpans as [TraceSpan, TraceSpan];
  assert.ok((two.start as number) >= (one.end as number), "the second worker request started after the first settled");
});

test("a per-model concurrency override beats the Provider's own limit", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    // 1200 ms per slow turn (ticket 09): the two Sessions are launched one
    // after the other, and a loaded host can take most of a second to get the
    // second one to its first request. No assertion depends on the exact value.
    agents: { worker: [slowSubmit(1200), slowSubmit(1200)], reviewer: [ACCEPT, ACCEPT] },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  // Provider-wide: two requests at once.
  await setLimits(daemon, { concurrency: 2 });
  const first = await launch(daemon, "wide one");
  const second = await launch(daemon, "wide two");
  for (const id of [first, second]) {
    const done = await waitForStatus(daemon, id, ["completed", "failed"]);
    assert.equal(done.status, "completed", `${id}: ${done.error ?? ""}`);
  }
  const wide = traceSpans(trace);
  assert.equal(maxInFlight(wide), 2, "the Provider's own limit of 2 lets two requests overlap");

  // Now pin the model to one request at a time: the override wins.
  const limited = await setLimits(daemon, { concurrency: 2, perModel: { m1: { concurrency: 1 } } });
  assert.deepEqual(limited.limits.perModel.m1, { concurrency: 1 });
  fs.rmSync(trace, { force: true });
  const third = await launch(daemon, "narrow one");
  const fourth = await launch(daemon, "narrow two");
  const queued = await waitForAnyQueued(daemon, [third, fourth]);
  // Either Session's Agent may be the one caught waiting; what matters is that
  // one of them reports `queued` while the other holds the only slot.
  assert.ok(["worker", "reviewer"].includes(queued), `a queued Agent: ${queued}`);
  for (const id of [third, fourth]) {
    const done = await waitForStatus(daemon, id, ["completed", "failed"]);
    assert.equal(done.status, "completed", `${id}: ${done.error ?? ""}`);
  }
  const narrow = traceSpans(trace);
  assert.equal(narrow.length, 4);
  assert.equal(maxInFlight(narrow), 1, "the per-model override of 1 wins over the Provider's 2");
});

test("a request budget delays the requests beyond it until the window rolls over", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  // worker: one request. reviewer: read, then accept. Three requests in all.
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Did the work." } }] }],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        ACCEPT,
      ],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  const windowMs = 900;
  const limited = await setLimits(daemon, { requestBudget: { requests: 2, windowMs } });
  assert.deepEqual(limited.limits.requestBudget, { requests: 2, windowMs });

  const session = await launch(daemon, "three requests, a budget of two");
  const done = await waitForStatus(daemon, session, ["completed", "failed"], 120_000);
  assert.equal(done.status, "completed", `the Session: ${done.error ?? ""}`);

  const spans = traceSpans(trace);
  assert.equal(spans.length, 3, "three requests were made");
  const [first, second, third] = spans as [TraceSpan, TraceSpan, TraceSpan];
  assert.ok((second.start as number) < (first.end as number) + windowMs, "the second request used the same window");
  const gap = third.start - first.start;
  // A loaded host can stretch everything, so only the wait itself is asserted:
  // the third request cannot start before the window the first two used up has
  // rolled over.
  assert.ok(
    gap >= windowMs - 50,
    `the third request waited for a new window: it started ${gap} ms after the first (window ${windowMs} ms)`,
  );
});

test("a faux 429 backs off with a growing delay, then succeeds without leaving a failed turn behind", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  const throttled = { stopReason: "error", errorMessage: "HTTP 429 Too Many Requests" };
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        throttled,
        throttled,
        throttled,
        { toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Did the work." } }] },
      ],
      reviewer: [ACCEPT],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  await setLimits(daemon, {
    throttle: { baseMs: 300, maxMs: 5000, maxRetries: 3, jitter: 0 },
    outage: { baseMs: 100, maxMs: 1000, budgetMs: 0, jitter: 0 },
  });

  const session = await launch(daemon, "get throttled");
  const done = await waitForStatus(daemon, session, ["completed", "failed"], 120_000);
  assert.equal(done.status, "completed", `the Session: ${done.error ?? ""}`);
  assert.equal(done.error, null);

  const spans = traceSpans(trace).filter((span) => span.slot === "worker");
  assert.equal(spans.length, 4, "three throttled attempts and the one that worked");
  assert.deepEqual(
    spans.map((span) => span.stopReason),
    ["error", "error", "error", "toolUse"],
  );
  const waits = [0, 1, 2].map((index) => {
    const before = spans[index] as TraceSpan;
    const after = spans[index + 1] as TraceSpan;
    return after.start - (before.end as number);
  });
  // 300 ms, then 600 ms, then 1200 ms: the delay doubles with every throttle.
  assert.ok(waits[0]! >= 290, `the first backoff was about 300 ms (${waits[0]} ms)`);
  assert.ok(waits[1]! >= 590, `the second backoff doubled (${waits[1]} ms)`);
  assert.ok(waits[2]! >= 1190, `the third backoff doubled again (${waits[2]} ms)`);
  assert.ok(waits[1]! > waits[0]!, `the delay grew (${waits[0]} → ${waits[1]} → ${waits[2]} ms)`);
  assert.ok(waits[2]! > waits[1]!, `the delay grew again (${waits[0]} → ${waits[1]} → ${waits[2]} ms)`);

  // A retried request is invisible to the conversation: one assistant turn.
  const worker = await transcriptOf(daemon, session, "worker");
  assert.equal(
    worker.filter((entry) => entry.role === "assistant").length,
    1,
    "the three failed attempts left no turn in the transcript",
  );
  assert.match(daemon.output(), /throttled \(HTTP 429 Too Many Requests\); retry 1 of 3 in 300 ms/);
});

test("a usage-limit error backs off and the request succeeds on the retry", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { stopReason: "error", errorMessage: "You have reached your usage limit for this 5-hour window" },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Did the work." } }] },
      ],
      reviewer: [ACCEPT],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  await setLimits(daemon, { throttle: { baseMs: 200, maxMs: 2000, maxRetries: 2, jitter: 0 } });
  const session = await launch(daemon, "hit the usage limit");
  const done = await waitForStatus(daemon, session, ["completed", "failed"], 120_000);
  assert.equal(done.status, "completed", `the Session: ${done.error ?? ""}`);

  const spans = traceSpans(trace).filter((span) => span.slot === "worker");
  assert.equal(spans.length, 2);
  const wait = (spans[1] as TraceSpan).start - ((spans[0] as TraceSpan).end as number);
  assert.ok(wait >= 190, `the usage limit was backed off (${wait} ms)`);
  assert.match(daemon.output(), /usage limit/);
});

test("v1's outage retry policy waits out a 503, and gives up once the outage budget is spent", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  const busy = { stopReason: "error", errorMessage: "503 Service Unavailable" };
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: { worker: [busy, busy, { toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "ok" } }] }], reviewer: [ACCEPT] },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  // A long outage budget: two 503s are waited out and the third attempt works.
  await setLimits(daemon, {
    outage: { baseMs: 200, maxMs: 2000, budgetMs: 10_000, jitter: 0 },
    throttle: { baseMs: 100, maxMs: 1000, maxRetries: 0, jitter: 0 },
  });
  const session = await launch(daemon, "survive the outage");
  const done = await waitForStatus(daemon, session, ["completed", "failed"], 120_000);
  assert.equal(done.status, "completed", `the Session: ${done.error ?? ""}`);
  const spans = traceSpans(trace).filter((span) => span.slot === "worker");
  assert.equal(spans.length, 3, "two outages and the attempt that worked");
  const first = (spans[1] as TraceSpan).start - ((spans[0] as TraceSpan).end as number);
  const second = (spans[2] as TraceSpan).start - ((spans[1] as TraceSpan).end as number);
  assert.ok(first >= 190, `the first wait was about the base delay (${first} ms)`);
  assert.ok(second >= 390, `the second wait doubled (${second} ms)`);
  assert.ok(second > first, `the wait grew, as v1's schedule does (${first} → ${second} ms)`);
  assert.match(daemon.output(), /503 Service Unavailable; retrying in/);

  // Now a budget of 100 ms: the outage outlasts it and the Session fails.
  writeScript(dir, "faux-script.json", {
    agents: { worker: Array.from({ length: 40 }, () => busy), reviewer: [ACCEPT] },
  });
  await setLimits(daemon, {
    outage: { baseMs: 30, maxMs: 200, budgetMs: 100, jitter: 0 },
    throttle: { baseMs: 100, maxMs: 1000, maxRetries: 0, jitter: 0 },
  });
  fs.rmSync(trace, { force: true });
  const failing = await launch(daemon, "run into a long outage");
  const failed = await waitForStatus(daemon, failing, ["completed", "failed"], 120_000);
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /503 Service Unavailable/);
  const attempts = readTrace(trace).filter((line) => line.slot === "worker").length;
  assert.ok(attempts > 1 && attempts < 12, `a handful of retries, not forever (${attempts})`);
  assert.match(daemon.output(), /giving up after \d+ retries over \d+s \(outage retry budget \d+s\)/);
});

test("pausing a Session frees its slot for another Session, and a paused Agent holds none", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    // See above: the slow turn is the window the second Session queues in, and
    // a loaded host can spend most of a second getting it to its first request.
    agents: { worker: [slowSubmit(1500)], reviewer: [ACCEPT] },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  await setLimits(daemon, { concurrency: 1 });
  const holder = await launch(daemon, "the Session that holds the slot");
  await waitFor("the holder's worker request to be in flight", async () =>
    readTraceEvents(trace).some((line) => line.kind === "request") ? true : null,
  );

  // The second Session queues for the only slot.
  const waiter = await launch(daemon, "the Session that has to queue");
  assert.equal(await waitForQueued(daemon, waiter), "worker");

  // Pause the queued Session: it must let go of nothing, hold nothing, and
  // make no request until it is resumed.
  const paused = await postJson(`${daemon.url}/api/sessions/${waiter}/pause`, daemon.token, {});
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  const before = readTrace(trace).length;

  // The holder finishes its whole Session: its reviewer's request gets the
  // slot the paused Session was queued for.
  const holderDone = await waitForStatus(daemon, holder, ["completed", "failed"], 120_000);
  assert.equal(holderDone.status, "completed", `the holder: ${holderDone.error ?? ""}`);
  assert.equal(
    readTrace(trace).filter((line) => line.slot === "worker").length,
    1,
    "the paused Session made no request while the slot was free",
  );

  // The paused Session is still waiting, still paused, with nothing running.
  await settle(250);
  const stillPaused = sessionOf((await getJson(`${daemon.url}/api/sessions/${waiter}`, daemon.token)).body);
  assert.equal(stillPaused.paused, true);
  assert.equal(stillPaused.status, "worker_working", "a paused Session keeps the phase it is paused in");
  assert.equal(readTrace(trace).length > before, true, "the holder's reviewer did reach the Provider");
  assert.equal(
    readTrace(trace).filter((line) => line.slot === "worker").length,
    1,
    "and no request of the paused Session slipped in",
  );

  // Resume: it takes the slot the holder gave back and completes.
  const resumed = await postJson(`${daemon.url}/api/sessions/${waiter}/resume`, daemon.token, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const waiterDone = await waitForStatus(daemon, waiter, ["completed", "failed"], 120_000);
  assert.equal(waiterDone.status, "completed", `the waiter: ${waiterDone.error ?? ""}`);
  assert.equal(readTrace(trace).filter((line) => line.slot === "worker").length, 2);
  assert.equal(maxInFlight(traceSpans(trace)), 1, "and nothing ever overlapped");
});

test("a slot is released after a success, after a failed request and after an abort", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "ok" } }] }],
      reviewer: [ACCEPT],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  await setLimits(daemon, {
    concurrency: 1,
    // Fatal errors only: no retries, so a failed request fails at once.
    throttle: { baseMs: 50, maxMs: 100, maxRetries: 0, jitter: 0 },
    outage: { baseMs: 50, maxMs: 100, budgetMs: 0, jitter: 0 },
  });

  // 1. After a success.
  const ok = await launch(daemon, "a Session that works");
  const okDone = await waitForStatus(daemon, ok, ["completed", "failed"]);
  assert.equal(okDone.status, "completed", okDone.error ?? "");

  // 2. After a failed request: a 429 that the retry policy does not retry
  // (maxRetries is 0 above), so the request fails and must give its slot back.
  writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ stopReason: "error", errorMessage: "HTTP 429 Too Many Requests" }],
      reviewer: [ACCEPT],
    },
  });
  const failing = await launch(daemon, "a Session whose request is throttled and fails");
  const failed = await waitForStatus(daemon, failing, ["completed", "failed"]);
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /429 Too Many Requests/);

  // 3. After a request that fails with a fatal error (the script runs out).
  writeScript(dir, "faux-script.json", { agents: { worker: [], reviewer: [ACCEPT] } });
  const exhausted = await launch(daemon, "a Session whose script runs out");
  const exhaustedDone = await waitForStatus(daemon, exhausted, ["completed", "failed"]);
  assert.equal(exhaustedDone.status, "failed");
  assert.match(exhaustedDone.error ?? "", /No more faux responses queued/);

  // 4. After an aborted Session, one that was aborted in the middle of a request.
  writeScript(dir, "faux-script.json", {
    agents: { worker: [slowSubmit(3000)], reviewer: [ACCEPT] },
  });
  const aborted = await launch(daemon, "a Session the Operator aborts");
  await waitFor("the aborted Session's request to be in flight", async () =>
    readTrace(trace).filter((line) => line.kind === "request").length >= 5 ? true : null,
  );
  const abortResponse = await postJson(`${daemon.url}/api/sessions/${aborted}/abort`, daemon.token, {});
  assert.equal(abortResponse.status, 200, JSON.stringify(abortResponse.body));
  assert.equal(sessionOf(abortResponse.body).status, "aborted");

  // 5. The slot is free: a later Session runs and completes, with the limit
  // still at one request at a time.
  writeScript(dir, "faux-script.json", {
    agents: { worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "ok" } }] }], reviewer: [ACCEPT] },
  });
  const last = await launch(daemon, "a Session that must still get the slot");
  const lastDone = await waitForStatus(daemon, last, ["completed", "failed"], 120_000);
  assert.equal(lastDone.status, "completed", `the slot was not released: ${lastDone.error ?? ""}`);
  assert.equal(maxInFlight(traceSpans(trace)), 1, "and nothing ever overlapped");
});

test("a Session aborted while it queues for a slot ends at once and holds nothing", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    // A generous turn: the Session launched while it runs has to reach its
    // first request and report `queued` inside it (ticket 09).
    agents: { worker: [slowSubmit(2000), slowSubmit(200)], reviewer: [ACCEPT, ACCEPT] },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  await setLimits(daemon, { concurrency: 1 });
  const holder = await launch(daemon, "holds the only slot");
  await waitFor("the holder's worker request to be in flight", async () =>
    readTraceEvents(trace).some((line) => line.kind === "request") ? true : null,
  );
  const queued = await launch(daemon, "queues, then is aborted");
  assert.equal(await waitForQueued(daemon, queued), "worker");

  const startedAt = Date.now();
  const aborted = await postJson(`${daemon.url}/api/sessions/${queued}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  assert.equal(sessionOf(aborted.body).status, "aborted");
  assert.ok(Date.now() - startedAt < 5_000, "the abort did not wait for the slot");

  // The holder finishes, and the aborted Session never made a request.
  const holderDone = await waitForStatus(daemon, holder, ["completed", "failed"], 120_000);
  assert.equal(holderDone.status, "completed", holderDone.error ?? "");
  assert.equal(readTrace(trace).filter((line) => line.slot === "worker").length, 1);

  // And the slot it never took is free for the next Session.
  const later = await launch(daemon, "the next Session");
  const laterDone = await waitForStatus(daemon, later, ["completed", "failed"], 120_000);
  assert.equal(laterDone.status, "completed", `the slot was not free: ${laterDone.error ?? ""}`);
  assert.equal(maxInFlight(traceSpans(trace)), 1);
});

test("aborting during a backoff ends the Session at once, and the daemon stops cleanly", async (t) => {
  const dir = tempDir(t, "pat-a-mat-limits-");
  const trace = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { stopReason: "error", errorMessage: "HTTP 429 Too Many Requests" },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "ok" } }] },
      ],
      reviewer: [ACCEPT],
    },
  });
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: trace },
  });
  t.after(() => daemon.stop());

  // A backoff of half a minute: the Session must not wait it out.
  await setLimits(daemon, { throttle: { baseMs: 30_000, maxMs: 60_000, maxRetries: 3, jitter: 0 } });
  const throttled = await launch(daemon, "throttled, then aborted");
  // The Agent is waiting for the Provider while it backs off.
  assert.equal(await waitForQueued(daemon, throttled), "worker");

  const startedAt = Date.now();
  const aborted = await postJson(`${daemon.url}/api/sessions/${throttled}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  assert.equal(sessionOf(aborted.body).status, "aborted");
  assert.ok(Date.now() - startedAt < 5_000, "the abort did not wait out the 30 s backoff");
  assert.equal(readTrace(trace).filter((line) => line.slot === "worker").length, 1, "no retry was made");

  // The daemon is still alive and responsive, and no timer of the abort keeps it busy.
  const health = await getJson(`${daemon.url}/api/health`, daemon.token);
  assert.equal(health.status, 200);

  // A Session that is still backing off when the daemon stops does not hold the
  // shutdown up: SIGTERM ends it well before the helper's 5 s kill.
  const backingOff = await launch(daemon, "backing off when the daemon stops");
  assert.equal(await waitForQueued(daemon, backingOff), "worker");
  const stoppingAt = Date.now();
  await daemon.stop();
  const stopMs = Date.now() - stoppingAt;
  assert.ok(stopMs < 4_500, `the daemon stopped while a Session was backing off (${stopMs} ms)`);
});
