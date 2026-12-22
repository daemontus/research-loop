/**
 * Compaction end to end with `handoff-restart` (ticket 29; ADR-0012): a real
 * daemon, a real rootless Podman Sandbox and the faux Provider.
 *
 * The ticket's acceptance criterion is the one this file proves: **the Agent
 * continues after a restart and the old history no longer appears in
 * requests**. In three forms:
 *
 * 1. a Session whose context crosses its budget **hands off**: the Agent's own
 *    model writes the handoff note (its own faux script key,
 *    `worker:compaction`), the request that triggered the handoff and every
 *    later request carry the bootstrap, the note, the Session state and the
 *    instruction to continue — and none of the old history, which is proven
 *    with a sentinel that is in an earlier request and in no later one. The
 *    Session goes on to submit its result, the reviewer accepts it and the
 *    Session completes: the note-writing call was not a turn of the Agent and
 *    the Workflow's control handoffs still work;
 * 2. **a second handoff** replaces the first fresh context: two compaction
 *    rows, two notes, and the last request carries the second note only;
 * 3. **a daemon crash after the handoff**: the recovered Agent's requests are
 *    still the fresh context, the pre-handoff sentinel is still absent, the
 *    note is not written or billed again, and the Session completes.
 *
 * The threshold is deterministic: the faux model's context window is pinned
 * through the Provider metadata API (`PUT /api/providers/faux/models/m1`), so
 * the budget comes from the model's own metadata.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FactoryStore } from "../src/daemon/store.ts";
import type { Compaction, TranscriptEntry } from "../src/schema.ts";
import {
  completeSetup,
  getJson,
  postJson,
  putJson,
  removeTestHome,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { readTrace, sessionOf, textOf, toolResults, waitForStatus, writeScript, type TraceLine } from "./helpers/session.ts";

/** The pinned window: a 10 000-token prompt budget (12 000 minus a 2 000-token output reserve). */
const CONTEXT_WINDOW = 12_000;
const MAX_OUTPUT = 2000;
const PROMPT_BUDGET = CONTEXT_WINDOW - MAX_OUTPUT;
/** The one price every request of these tests is costed at: 1 / 2 micro-USD per token. */
const PRICE = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };

const SENTINEL = "SENTINEL-OLD-HISTORY";
const NOTE_ONE = "HANDOFF-NOTE-ONE the numbers were listed; submit the result next";
const NOTE_TWO = "HANDOFF-NOTE-TWO the second listing is done; submit the result now";

/** The numbers the worker lists: far more than the 10 000-token budget. */
const BIG_LISTING = "seq 1 20000";

interface ScriptTurn {
  text?: string;
  toolCalls?: Array<{ name: string; arguments?: Record<string, unknown> }>;
  usage?: Record<string, number>;
  delayMs?: number;
}

/** A worker turn that runs one bash command. */
function bash(command: string, extra: Partial<ScriptTurn> = {}): ScriptTurn {
  return { toolCalls: [{ name: "bash", arguments: { command } }], ...extra };
}

/** A worker turn that submits the result. */
function submit(extra: Partial<ScriptTurn> = {}): ScriptTurn {
  return {
    toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "The work is done." } }],
    ...extra,
  };
}

/** The reviewer's turn: accept what the worker submitted. */
function accept(): ScriptTurn {
  return { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }], usage: { input: 90, output: 10 } };
}

function scriptFile(dir: string, agents: Record<string, unknown>): string {
  return writeScript(dir, "faux-script.json", { agents });
}

/** Pin the faux model: the compaction threshold and the price. */
async function pinFauxModel(daemon: DaemonHandle): Promise<void> {
  const pinned = await putJson(`${daemon.url}/api/providers/faux/models/m1`, daemon.token, {
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT,
    cost: PRICE,
  });
  assert.equal(pinned.status, 200, `could not pin the faux model: ${JSON.stringify(pinned.body)}`);
}

/** The worker's requests, in order. */
function workerRequests(traceFile: string): TraceLine[] {
  return readTrace(traceFile).filter((line) => line.slot === "worker");
}

/** The note writer's requests (the Agent's own model, under its own script key). */
function noteRequests(traceFile: string): TraceLine[] {
  return readTrace(traceFile).filter((line) => line.slot === "worker:compaction");
}

async function compactionsOf(daemon: DaemonHandle, sessionId: string): Promise<Compaction[]> {
  const listed = await getJson(`${daemon.url}/api/sessions/${sessionId}/agents/worker/compactions`, daemon.token);
  assert.equal(listed.status, 200, `compactions: ${JSON.stringify(listed.body)}`);
  return (listed.body as { compactions: Compaction[] }).compactions;
}

async function transcriptOf(daemon: DaemonHandle, sessionId: string): Promise<TranscriptEntry[]> {
  const page = await getJson(
    `${daemon.url}/api/sessions/${sessionId}/agents/worker/transcript?limit=500`,
    daemon.token,
  );
  assert.equal(page.status, 200, `transcript: ${JSON.stringify(page.body)}`);
  return (page.body as { entries: TranscriptEntry[] }).entries;
}

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** Launch a one-shot Session whose worker binds handoff-restart with no compaction model of its own. */
async function launchHandoff(daemon: DaemonHandle): Promise<string> {
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "List the numbers and report.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: {
      worker: { definition: "worker", compaction: { strategy: "handoff-restart" } },
      reviewer: { definition: "reviewer" },
    },
  });
  assert.equal(launched.status, 201, `the launch failed: ${JSON.stringify(launched.body)}`);
  const session = sessionOf(launched.body);
  assert.deepEqual(
    json(session.bindings.map((binding) => binding.compaction)),
    [
      { strategy: "handoff-restart", model: null, options: {} },
      { strategy: "truncation", model: null, options: {} },
    ],
    "the Slot's compaction binding is resolved onto the Session, with no compaction model of its own",
  );
  return session.id;
}

test("a Session crossing its context threshold hands off, continues in the fresh context, and the old history is gone from every later request", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-handoff-e2e-"));
  const script = scriptFile(dir, {
    worker: [
      // The first listing is small: it stays in the history for one more request.
      bash(`echo ${SENTINEL}`),
      // The second is far over the budget: the next request hands off.
      bash(BIG_LISTING),
      // The reply to the handoff request is a tool call, so the same run makes
      // another request after the handoff: it must carry the fresh context and
      // the answer to that tool call, and no old history.
      bash("echo AFTER-HANDOFF"),
      submit(),
    ],
    reviewer: [accept()],
    "worker:compaction": [{ text: NOTE_ONE, usage: { input: 500, output: 100 } }],
  });
  const traceFile = path.join(dir, "trace.jsonl");
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: script, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await completeSetup(daemon);
  await pinFauxModel(daemon);
  const sessionId = await launchHandoff(daemon);

  // The Session continues through its normal control handoff: the worker's
  // submit_result and the reviewer's accept_result both work in the fresh
  // context, and the Session completes.
  const done = await waitForStatus(daemon, sessionId, ["completed", "failed", "aborted"]);
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${daemon.output()}`);

  // The compaction row.
  const compactions = await compactionsOf(daemon, sessionId);
  assert.equal(compactions.length, 1, `compactions: ${JSON.stringify(compactions)}`);
  const row = compactions[0]!;
  assert.equal(row.id, `cmp_${sessionId}_worker_1`);
  assert.equal(row.seq, 1);
  assert.equal(row.request, 3, "the third worker request is the one over the budget");
  assert.equal(row.strategy, "handoff-restart");
  assert.equal(row.compactionModel, null, "the Slot named no compaction model: the Agent's own model wrote the note");
  assert.equal(row.budget, PROMPT_BUDGET);
  assert.ok(row.tokensBefore > PROMPT_BUDGET, `${row.tokensBefore} > ${row.budget}`);
  assert.ok(row.tokensAfter <= PROMPT_BUDGET, `${row.tokensAfter} <= ${row.budget}`);
  assert.equal(row.overBudget, false);
  assert.equal(row.usageKey, `aux:compaction:${sessionId}:worker:1`);
  assert.equal(row.costMicros, 700, "one note-writing call: 500 input + 100 output tokens at 1/2 micro-USD");
  assert.equal(
    row.notes,
    `wrote a handoff note (${NOTE_ONE.length} characters) with faux/m1 and restarted in a fresh context: ` +
      `bootstrap + note + session state, ${row.tokensAfter} tokens`,
  );

  // The note-writing call is one durable aux usage row.
  const store = new FactoryStore(path.join(daemon.home, "factory.db"));
  t.after(() => store.close());
  const aux = store.listUsageRecords().filter((record) => record.requestKey.startsWith("aux:compaction:"));
  assert.deepEqual(json(aux.map((record) => record.requestKey)), [`aux:compaction:${sessionId}:worker:1:1`]);
  assert.equal(aux[0]!.tokensInput, 500);
  assert.equal(aux[0]!.tokensOutput, 100);
  assert.equal(aux[0]!.costMicros, 700);

  // The worker's four requests: the second still carried the old history, and
  // the third and fourth carried the fresh context and nothing else. The
  // fourth is the same run's next request after a tool call: the fresh context
  // plus that answer, with no old history in it.
  const requests = workerRequests(traceFile);
  assert.equal(requests.length, 4, `worker requests: ${requests.map((line) => line.request).join(", ")}`);
  assert.deepEqual(
    requests.map((line) => line.messages.map((message) => message.role)),
    [
      ["system", "user"],
      ["system", "user", "assistant", "toolResult"],
      ["system", "user", "user", "user", "user"],
      ["system", "user", "user", "user", "user", "assistant", "toolResult"],
    ],
    "every request from the handoff on carries the bootstrap, the note, the Session state and the instruction to continue",
  );
  const afterTool = requests[3]!;
  assert.equal(
    (afterTool.messages[6]!.text ?? "").includes("AFTER-HANDOFF"),
    true,
    "the tool call of the handoff's own request was executed in the fresh context and its answer carried",
  );
  assert.equal(JSON.stringify(afterTool).includes(SENTINEL), false, "and the old history is in no later request either");
  assert.equal(
    JSON.stringify(requests[1]).includes(SENTINEL),
    true,
    "the sentinel was in a request before the handoff, so its absence later means something",
  );
  const fresh = requests[2]!;
  const freshJson = JSON.stringify(fresh);
  assert.equal(freshJson.includes(SENTINEL), false, "the old history is in no later request");
  assert.equal(freshJson.includes(BIG_LISTING), false, "nor the big listing that pushed the context over");
  assert.equal(fresh.messages[1]!.text?.startsWith("## Task"), true, "the Session's opening is still first");
  assert.equal(fresh.messages[2]!.text, `[handoff note: written by the Agent before the restart]\n${NOTE_ONE}`);
  assert.match(fresh.messages[3]!.text ?? "", /^\[session state: reported by the Factory at the handoff\]\n/);
  assert.equal(
    fresh.messages[4]!.text,
    "Continue the task from the handoff note and the session state above.",
    "the fresh context ends with the instruction to continue",
  );

  // One note-writing request, by the Agent's own model, over the old history.
  const notes = noteRequests(traceFile);
  assert.equal(notes.length, 1, "one note-writing call");
  assert.equal(notes[0]!.model, "m1");
  assert.equal(JSON.stringify(notes[0]).includes(SENTINEL), true, "the writer read the history it was handing off");

  // The transcript keeps every pre-handoff entry, and the three handoff
  // entries are marked with the handoff's id and their purposes.
  const entries = await transcriptOf(daemon, sessionId);
  const handoffEntries = entries.filter((entry) => entry.handoffId !== undefined);
  assert.deepEqual(
    handoffEntries.map((entry) => `${entry.handoffId}:${entry.role}:${entry.source}:${entry.purpose}`),
    [
      `cmp_${sessionId}_worker_1:user:factory:handoff-note`,
      `cmp_${sessionId}_worker_1:user:factory:handoff-state`,
      `cmp_${sessionId}_worker_1:user:factory:handoff-continue`,
    ],
  );
  assert.equal(
    entries.some((entry) => entry.role === "toolResult" && textOf(entry).includes(SENTINEL)),
    true,
    "the pre-handoff tool result is still in the transcript",
  );
  assert.equal(
    entries.some((entry) => JSON.stringify(entry.message).includes(BIG_LISTING)),
    true,
    "the assistant turn that ran the big listing is still in the transcript, though no later request carries it",
  );
  assert.equal(
    entries.some((entry) => entry.role === "toolResult" && textOf(entry).includes("19999\n20000")),
    true,
    "and so is its output",
  );
  const firstHandoff = handoffEntries[0]!.seq;
  assert.ok(
    entries.filter((entry) => entry.role === "toolResult" && textOf(entry).includes(SENTINEL))[0]!.seq < firstHandoff,
    "the old history comes before the handoff entries",
  );
  // The workflow's control handoffs still work in the fresh context, and the
  // note-writing call was no turn of the Agent: one submit_result, one
  // accept_result, and no nudge at all.
  assert.equal(
    entries.filter((entry) => entry.purpose === "nudge").length,
    0,
    "no nudge: every worker turn called a control tool, and the note-writing call is not a turn",
  );
  assert.equal(toolResults(entries, "submit_result").length, 1, "the worker's submit_result was accepted once");
});

test("a second handoff replaces the first fresh context: two notes, and the last request carries only the second", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-handoff-twice-"));
  const script = scriptFile(dir, {
    worker: [
      // The first listing pushes the next request over the budget: handoff 1.
      bash(`${BIG_LISTING} | head -n 20000`),
      // The second does it again, from the fresh context: handoff 2.
      bash(`${BIG_LISTING} | tail -n 20000`),
      submit(),
    ],
    reviewer: [accept()],
    "worker:compaction": [
      { text: NOTE_ONE, usage: { input: 500, output: 100 } },
      { text: NOTE_TWO, usage: { input: 600, output: 100 } },
    ],
  });
  const traceFile = path.join(dir, "trace.jsonl");
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: script, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await completeSetup(daemon);
  await pinFauxModel(daemon);
  const sessionId = await launchHandoff(daemon);

  const done = await waitForStatus(daemon, sessionId, ["completed", "failed", "aborted"]);
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${daemon.output()}`);

  // Two handoffs, each its own row, its own id and its own note.
  const compactions = await compactionsOf(daemon, sessionId);
  assert.equal(compactions.length, 2, `compactions: ${JSON.stringify(compactions)}`);
  assert.deepEqual(json(compactions.map((entry) => `${entry.id}:${entry.request}`)), [
    `cmp_${sessionId}_worker_1:2`,
    `cmp_${sessionId}_worker_2:3`,
  ]);
  for (const entry of compactions) {
    assert.equal(entry.strategy, "handoff-restart");
    assert.equal(entry.overBudget, false);
    assert.ok(entry.tokensBefore > PROMPT_BUDGET, `${entry.tokensBefore} > ${entry.budget}`);
    assert.ok(entry.tokensAfter <= PROMPT_BUDGET, `${entry.tokensAfter} <= ${entry.budget}`);
  }
  assert.deepEqual(json(compactions.map((entry) => entry.costMicros)), [700, 800], "each note's own cost");

  // The worker's third request carries the second fresh context: one note,
  // the second, and nothing of the first fresh context or the old history.
  const requests = workerRequests(traceFile);
  assert.equal(requests.length, 3);
  const second = requests[2]!;
  assert.deepEqual(second.messages.map((message) => message.role), ["system", "user", "user", "user", "user"]);
  assert.equal(second.messages[2]!.text, `[handoff note: written by the Agent before the restart]\n${NOTE_TWO}`);
  const secondJson = JSON.stringify(second);
  assert.equal(secondJson.includes(NOTE_ONE), false, "the first fresh context is gone, not accumulated");
  assert.equal(secondJson.includes(BIG_LISTING), false, "nor the history the first handoff dropped");
  // The first handoff's request carried the first note.
  assert.equal(
    requests[1]!.messages[2]!.text,
    `[handoff note: written by the Agent before the restart]\n${NOTE_ONE}`,
  );
  // The note writer read the previous note when it wrote the second.
  const notes = noteRequests(traceFile);
  assert.equal(notes.length, 2);
  assert.equal(JSON.stringify(notes[1]).includes(NOTE_ONE), true, "the second note writer saw the first note");
  assert.equal(
    notes[0]!.messages.some((message) => (message.text ?? "").startsWith("1\n2\n3\n4\n5")),
    true,
    "and the first one the old history it replaced (the listing's own output; the trace clips tool text at 200 characters)",
  );
  assert.equal(JSON.stringify(notes[0]).includes(NOTE_ONE), false, "the first note writer had no earlier note to read");

  // The transcript holds both handoff groups and the whole history.
  const entries = await transcriptOf(daemon, sessionId);
  const handoffEntries = entries.filter((entry) => entry.handoffId !== undefined);
  assert.deepEqual(
    handoffEntries.map((entry) => `${entry.handoffId}:${entry.purpose}`),
    [
      `cmp_${sessionId}_worker_1:handoff-note`,
      `cmp_${sessionId}_worker_1:handoff-state`,
      `cmp_${sessionId}_worker_1:handoff-continue`,
      `cmp_${sessionId}_worker_2:handoff-note`,
      `cmp_${sessionId}_worker_2:handoff-state`,
      `cmp_${sessionId}_worker_2:handoff-continue`,
    ],
    "two handoffs, three marked entries each",
  );
  assert.equal(
    entries.some((entry) => JSON.stringify(entry.message).includes(BIG_LISTING)),
    true,
    "the dropped history is still in the transcript",
  );
});

test("a daemon crash after the handoff: the recovered Agent's requests are still the fresh context, and the sentinel is still absent", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-handoff-crash-"));
  const script = scriptFile(dir, {
    worker: [
      bash(`echo ${SENTINEL}`),
      bash(BIG_LISTING),
      // The turn in flight when the daemon dies: slow, so the crash lands first.
      submit({ delayMs: 8000 }),
    ],
    reviewer: [accept()],
    "worker:compaction": [{ text: NOTE_ONE, usage: { input: 500, output: 100 } }],
  });
  const traceFile = path.join(dir, "trace.jsonl");
  const env = { PAT_A_MAT_FAUX_SCRIPT: script, PAT_A_MAT_FAUX_TRACE: traceFile };
  let current: DaemonHandle | null = null;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-handoff-crash-home-"));
  t.after(async () => {
    await current?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    removeTestHome(home);
  });
  const start = async (): Promise<DaemonHandle> => {
    current = await startDaemonProcess({ home, env });
    return current;
  };
  let daemon = await start();
  await completeSetup(daemon);
  await pinFauxModel(daemon);
  const sessionId = await launchHandoff(daemon);

  // Wait for the handoff: its compaction row is stored before the request that
  // carries the fresh context goes out, so the row is there while that request
  // is still in flight.
  await waitFor(
    "the handoff to be recorded",
    async () => ((await compactionsOf(daemon, sessionId)).length === 1 ? true : null),
    { timeoutMs: 60_000, intervalMs: 50 },
  );
  const beforeCrash = workerRequests(traceFile);
  assert.equal(beforeCrash.length, 3, "the request that carries the fresh context is in flight");
  assert.equal(JSON.stringify(beforeCrash[1]).includes(SENTINEL), true, "the sentinel was in a request before the handoff");
  assert.equal(JSON.stringify(beforeCrash[2]).includes(SENTINEL), false, "and not in the handoff's own request");

  // Crash the daemon, then restart it on the same data directory with the same
  // script minus the delay, so the recovered Agent's turn is fast.
  await daemon.crash();
  scriptFile(dir, {
    worker: [bash(`echo ${SENTINEL}`), bash(BIG_LISTING), submit()],
    reviewer: [accept()],
    "worker:compaction": [{ text: NOTE_ONE, usage: { input: 500, output: 100 } }],
  });
  daemon = await start();
  const done = await waitForStatus(daemon, sessionId, ["completed", "failed", "aborted"]);
  assert.equal(done.status, "completed", `the recovered Session failed: ${done.error ?? ""}\n${daemon.output()}`);

  // The recovered Agent made one request, the continuation of the fresh
  // context — not of the transcript it really holds.
  const requests = workerRequests(traceFile);
  assert.equal(requests.length, 4, `worker requests: ${requests.map((line) => line.request).join(", ")}`);
  const recovered = requests[3]!;
  assert.deepEqual(
    recovered.messages.map((message) => message.role),
    ["system", "user", "user", "user", "user"],
    "the recovered Agent's request is the bootstrap, the note, the Session state and the instruction to continue",
  );
  assert.equal(JSON.stringify(recovered).includes(SENTINEL), false, "the pre-handoff sentinel is still absent");
  assert.equal(JSON.stringify(recovered).includes(BIG_LISTING), false, "nor the big listing");
  assert.equal(recovered.messages[2]!.text, `[handoff note: written by the Agent before the restart]\n${NOTE_ONE}`);
  assert.match(recovered.messages[3]!.text ?? "", /^\[session state: reported by the Factory at the handoff\]\n/);
  assert.equal(recovered.messages[4]!.text, "Continue the task from the handoff note and the session state above.");

  // Recovery wrote no second note, logged no second compaction and billed none.
  assert.equal(noteRequests(traceFile).length, 1, "the note was not written again");
  const compactions = await compactionsOf(daemon, sessionId);
  assert.equal(compactions.length, 1, "no second compaction record");
  assert.equal(compactions[0]!.id, `cmp_${sessionId}_worker_1`);
  const store = new FactoryStore(path.join(home, "factory.db"));
  t.after(() => store.close());
  const aux = store.listUsageRecords().filter((record) => record.requestKey.startsWith("aux:compaction:"));
  assert.deepEqual(json(aux.map((record) => record.requestKey)), [`aux:compaction:${sessionId}:worker:1:1`]);
  // The transcript still holds the whole history and the one handoff group.
  const entries = await transcriptOf(daemon, sessionId);
  assert.equal(
    entries.some((entry) => entry.role === "toolResult" && textOf(entry).includes(SENTINEL)),
    true,
    "the pre-handoff history is still in the transcript",
  );
  assert.equal(
    entries.filter((entry) => entry.handoffId !== undefined).length,
    3,
    "exactly one handoff group: recovery replayed it, it did not make a new one",
  );
});

test("a wait and its wake behave normally after a handoff: the whole-transcript lookups still find everything", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-handoff-wait-"));
  const script = scriptFile(dir, {
    worker: [
      bash(`echo ${SENTINEL}`),
      bash(BIG_LISTING),
      // The reply to the handoff request is a `wait`: the turn ends, the Agent
      // sleeps at no cost, and the timer wakes it in the fresh context.
      { toolCalls: [{ name: "wait", arguments: { for: ["timer"], timeout: 400 } }] },
      submit(),
    ],
    reviewer: [accept()],
    "worker:compaction": [{ text: NOTE_ONE, usage: { input: 500, output: 100 } }],
  });
  const traceFile = path.join(dir, "trace.jsonl");
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: script, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await completeSetup(daemon);
  await pinFauxModel(daemon);
  const sessionId = await launchHandoff(daemon);

  const done = await waitForStatus(daemon, sessionId, ["completed", "failed", "aborted"]);
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${daemon.output()}`);
  assert.equal((await compactionsOf(daemon, sessionId)).length, 1, "the handoff happened once");

  // The wait's wake message was delivered in the fresh context: the request
  // after the wake carries the fresh context, the wait call and its result,
  // and the wake message — and none of the old history.
  const requests = workerRequests(traceFile);
  assert.equal(requests.length, 4, `worker requests: ${requests.map((line) => line.request).join(", ")}`);
  const afterWake = requests[3]!;
  assert.deepEqual(
    afterWake.messages.map((message) => message.role),
    ["system", "user", "user", "user", "user", "assistant", "toolResult", "user"],
    "the fresh context, the wait call, its accepted result and the wake message",
  );
  assert.equal(afterWake.messages[2]!.text, `[handoff note: written by the Agent before the restart]\n${NOTE_ONE}`);
  const wakeText = afterWake.messages[7]!.text ?? "";
  assert.match(wakeText, /timer|timeout|wake/i, `the wake message says the timeout passed: ${wakeText}`);
  assert.equal(JSON.stringify(afterWake).includes(SENTINEL), false, "and the old history is still absent after the wake");

  // The transcript: the wait result and the wake entry, after the handoff.
  const entries = await transcriptOf(daemon, sessionId);
  assert.equal(
    entries.filter((entry) => entry.purpose === "wait-wake").length,
    1,
    "one wake entry, delivered once after the handoff",
  );
  const handoffSeq = entries.find((entry) => entry.handoffId !== undefined)!.seq;
  assert.ok(
    entries.some((entry) => entry.purpose === "wait-wake") &&
      entries.filter((entry) => entry.purpose === "wait-wake")[0]!.seq > handoffSeq,
    "the wake comes after the handoff entries",
  );
  assert.equal(toolResults(entries, "submit_result").length, 1, "the submission after the wake was accepted once");
  assert.equal(
    entries.some((entry) => entry.role === "toolResult" && textOf(entry).includes(SENTINEL)),
    true,
    "the whole transcript is still there",
  );
});
