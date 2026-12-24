/**
 * `handoff-restart` at the Factory level (ticket 29; ADR-0012), without a
 * daemon or Podman: an in-process Factory with a fake ContainerRuntime, the
 * real SQLite store, the real transcripts and compaction log, and faux turns
 * that only call control tools (so no Container ever starts).
 *
 * It proves what the seam-3 unit tests cannot:
 * - `handoff-restart` is in the **production** registry (the Factory is
 *   constructed with no `compactionStrategies` option), the strategy list
 *   offers it, and a Slot can bind it with no compaction model of its own;
 * - at launch the note writer resolves: with no `compaction.model` the Slot's
 *   **Agent model** is resolved as the note writer under the faux script key
 *   `<slot>:compaction`, so a script that cannot serve the note is a `400`
 *   before anything exists, and a `handoff-restart` Slot takes no options;
 * - a Session crossing its budget hands off: the request that triggered it and
 *   every later request carry **bootstrap + note + Session state + continue**
 *   and none of the old history, the Session goes on to submit its result and
 *   its reviewer accepts it, the transcript keeps the whole history with the
 *   three handoff entries marked, and the compaction row carries the note's
 *   cost and usage key;
 * - the note-writing call is not a turn of the Agent: it is not in the
 *   transcript, it does not count as a nudge, and the Workflow's handoffs still
 *   work;
 * - a recovered Factory replays the **fresh context** from the transcript
 *   alone: the recovered Agent's requests carry the note and not the old
 *   history, the note is not written again, and its usage is not billed twice;
 * - the note's usage counts towards the Session's token budget;
 * - a note writer that fails leaves the request uncompacted, logs it and
 *   never fails the Session.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ContainerRuntime } from "../src/container/types.ts";
import { FAUX_SCRIPT_ENV, FAUX_TRACE_ENV, type FauxTraceRecord } from "../src/models/faux.ts";
import {
  HANDOFF_CONTINUE_TEXT,
  HANDOFF_NOTE_HEADER,
  HANDOFF_RESTART_STRATEGY,
  HANDOFF_STATE_HEADER,
} from "../src/compaction/index.ts";
import { FactoryStore, type SessionRow } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { Factory } from "../src/sessions/manager.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";
import { THIRD_REQUEST_OVER, measureOpening, windowAbove } from "./helpers/opening-size.ts";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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
    throw new Error("the handoff-restart factory tests only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

/** The pinned window: the measured opening request plus room for the first long turn, not for the second. */
const { contextWindow: CONTEXT_WINDOW, maxTokens: MAX_OUTPUT, promptBudget: PROMPT_BUDGET } = windowAbove(
  await measureOpening(),
  THIRD_REQUEST_OVER,
);

const SENTINEL = "SENTINEL-OLD-HISTORY";
const NOTE = "HANDOFF-NOTE the draft is done; call submit_result next";
const DRAFT = "Draft. " + SENTINEL + " " + "x".repeat(8000);
const DRAFT_TWO = "Almost. " + "y".repeat(4000);

/**
 * The script: two long text turns (so the third worker request is over the
 * budget), the submission, the reviewer's acceptance, and the note
 * writer's own turn under `worker:compaction` — the Agent's own model.
 */
function script(extra: Record<string, unknown> = {}): unknown {
  return {
    agents: {
      worker: [
        { text: DRAFT, usage: { input: 100, output: 20 } },
        { text: DRAFT_TWO, usage: { input: 110, output: 20 } },
        {
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "The work is done." } }],
          usage: { input: 120, output: 30 },
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }], usage: { input: 90, output: 10 } },
      ],
      "worker:compaction": [{ text: NOTE, usage: { input: 500, output: 100 } }],
      ...extra,
    },
  };
}

interface Harness {
  factory: Factory;
  home: string;
  store: FactoryStore;
  logs: string[];
  traceFile: string;
  scriptFile: string;
}

function harness(dir: string, options: { script?: unknown } = {}): Harness {
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const logs: string[] = [];
  const traceFile = path.join(dir, "trace.jsonl");
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(scriptFile, JSON.stringify(options.script ?? script()));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [FAUX_SCRIPT_ENV]: scriptFile,
    [FAUX_TRACE_ENV]: traceFile,
  };
  const factory = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => logs.push(line) });
  return { factory, home, store, logs, traceFile, scriptFile };
}

/** Close a harness and remove its data directory in one hook (a view left mounted would EBUSY). */
async function closeHarness(t: { after: (fn: () => void | Promise<void>) => void }, h: Harness, dir: string): Promise<void> {
  t.after(async () => {
    await h.factory.close();
    h.store.close();
    removeTestHome(h.home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

/** Price faux/m1 and pin its context window: the measured prompt budget. */
function pinFauxModel(factory: Factory): void {
  factory.providers.ensureBuiltinProviders();
  factory.providers.putModel("faux", "m1", {
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
}

async function waitForSession(
  store: FactoryStore,
  id: string,
  predicate: (session: SessionRow) => boolean,
  what: string,
): Promise<SessionRow> {
  return await waitFor(
    what,
    async () => {
      const row = store.getSession(id);
      if (row === null) return null;
      return predicate(row) ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 10 },
  );
}

/** The request lines of the faux trace file (all slots). */
function readTraceFile(file: string): FauxTraceRecord[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as FauxTraceRecord & { kind?: string })
    .filter((record) => record.kind === "request") as FauxTraceRecord[];
}

function workerRequests(file: string): FauxTraceRecord[] {
  return readTraceFile(file).filter((record) => record.slot === "worker");
}

function noteRequests(file: string): FauxTraceRecord[] {
  return readTraceFile(file).filter((record) => record.slot === "worker:compaction");
}

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** The one-shaped script of a Session that binds handoff-restart to its worker. */
function handoffBindings(): Record<string, unknown> {
  return {
    worker: { definition: "worker", compaction: { strategy: HANDOFF_RESTART_STRATEGY } },
    reviewer: { definition: "reviewer" },
  };
}

test("handoff-restart is in the production registry, takes no options, and resolves its note writer at launch", async (t) => {
  const dir = tempDir("pat-a-mat-handoff-validate-");
  // No compactionStrategies option: the production registry must hold it.
  const h = harness(dir);
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);

  const list = h.factory.compactionStrategyList();
  const entry = list.strategies.find((candidate) => candidate.name === HANDOFF_RESTART_STRATEGY);
  assert.ok(entry !== undefined, `handoff-restart must be registered in production: ${list.strategies.map((s) => s.name).join(", ")}`);
  assert.equal(entry.requiresModel, false, "the Agent's own model writes the note when the Slot names none");
  assert.deepEqual(json(entry.options), [], "no options");
  assert.match(entry.description, /handoff note/);
  assert.match(entry.description, /fresh context/);
  assert.equal(list.default, "truncation");
  assert.deepEqual(list.strategies.map((candidate) => candidate.name), [
    "truncation",
    "threshold-summary",
    "triage-walk",
    "handoff-restart",
  ]);

  const refuse = async (compaction: unknown, code: string, pattern: RegExp): Promise<void> => {
    await assert.rejects(
      async () =>
        await h.factory.launch({
          prompt: "Do the task.",
          model: "faux/m1",
          workflow: "one-shot",
          bindings: { worker: { definition: "worker", compaction } } as never,
        }),
      (error: unknown) => {
        assert.ok(error instanceof FactoryError, `expected a FactoryError, got ${String(error)}`);
        assert.equal(error.status, 400);
        assert.equal(error.code, code);
        assert.match(error.message, pattern);
        return true;
      },
    );
  };
  // It declares no options: any option is refused.
  await refuse(
    { strategy: "handoff-restart", options: { thresholdPercent: 80 } },
    "invalid_compaction_option",
    /has no option "thresholdPercent": it takes no options/,
  );
  // A compaction model the Slot names must resolve, like any other model.
  await refuse({ strategy: "handoff-restart", model: "not-a-model" }, "unsupported_model", /must look like/);
  // Nothing was created by the refusals.
  assert.deepEqual(h.store.listSessions(), [], "a refused launch leaves no Session behind");

  // With no compaction model the note writer is the Slot's **own** model: its
  // faux script key is `<slot>:compaction`, so a script that cannot serve the
  // note is a 400 at launch, not a failing compaction on every request.
  const missingNoteFile = path.join(dir, "no-note-script.json");
  fs.writeFileSync(missingNoteFile, JSON.stringify({ agents: { worker: [{ text: "hi" }], reviewer: [] } }));
  const bareDir = tempDir("pat-a-mat-handoff-nonote-");
  const home = path.join(bareDir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const bare = new Factory({
    home,
    store,
    env: { ...process.env, [FAUX_SCRIPT_ENV]: missingNoteFile },
    containers: fakeRuntime,
  });
  t.after(async () => {
    await bare.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(bareDir, { recursive: true, force: true });
  });
  bare.providers.ensureBuiltinProviders();
  bare.providers.putModel("faux", "m1", { contextWindow: CONTEXT_WINDOW, maxTokens: MAX_OUTPUT });
  await assert.rejects(
    async () =>
      await bare.launch({
        prompt: "Do the task.",
        model: "faux/m1",
        workflow: "one-shot",
        bindings: handoffBindings() as never,
      }),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError, `expected a FactoryError, got ${String(error)}`);
      assert.equal(error.status, 400);
      assert.equal(error.code, "faux_script_invalid");
      assert.match(error.message, /has no turns for Slot "worker:compaction"/);
      return true;
    },
  );
  assert.deepEqual(store.listSessions(), [], "no Session was created");
  assert.equal(fs.existsSync(path.join(home, "sessions")), false, "and no Sandbox directory");

  // A launch that names a compaction model of its own persists it on the
  // binding; with none, the binding says so and resolves to no model.
  const launched = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: handoffBindings() as never,
  });
  assert.deepEqual(json(launched.bindings.map((binding) => binding.compaction)), [
    { strategy: "handoff-restart", model: null, options: {} },
    { strategy: "truncation", model: null, options: {} },
  ]);
  await waitForSession(
    h.store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
});

test("a Session crossing its budget hands off: the next request carries bootstrap + note + state + continue, and the Session submits and completes", async (t) => {
  const dir = tempDir("pat-a-mat-handoff-factory-");
  const h = harness(dir);
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);
  const launched = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: handoffBindings() as never,
  });
  const done = await waitForSession(
    h.store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);

  // The compaction row: one handoff, from the third worker request.
  const compactions = h.factory.compactions(launched.id, "worker");
  assert.equal(compactions.length, 1, `compactions: ${JSON.stringify(compactions)}`);
  const row = compactions[0]!;
  assert.equal(row.id, `cmp_${launched.id}_worker_1`, "the record's id is the handoff's id");
  assert.equal(row.seq, 1);
  assert.equal(row.request, 3, "the third request is the one over the budget");
  assert.equal(row.strategy, "handoff-restart");
  assert.equal(row.compactionModel, null, "the Slot named no compaction model: the Agent's own model wrote the note");
  assert.equal(row.budget, PROMPT_BUDGET);
  assert.ok(row.tokensBefore > PROMPT_BUDGET, `${row.tokensBefore} > ${row.budget}`);
  assert.ok(row.tokensAfter <= PROMPT_BUDGET, `${row.tokensAfter} <= ${row.budget}`);
  assert.equal(row.overBudget, false);
  assert.equal(row.usageKey, `aux:compaction:${launched.id}:worker:1`);
  assert.equal(row.costMicros, 700, "one note-writing call: 500 input + 100 output tokens at 1/2 micro-USD");
  assert.equal(
    row.notes,
    `wrote a handoff note (${NOTE.length} characters) with faux/m1 and restarted in a fresh context: ` +
      `bootstrap + note + session state, ${row.tokensAfter} tokens`,
  );

  // The note-writing call is one durable aux usage row, and it counts in the
  // Session's totals like any other model request.
  const aux = h.store.listUsageRecords().filter((record) => record.requestKey.startsWith("aux:compaction:"));
  assert.deepEqual(
    json(aux.map((record) => record.requestKey)),
    [`aux:compaction:${launched.id}:worker:1:1`],
  );
  for (const record of aux) {
    assert.equal(record.tokensInput, 500);
    assert.equal(record.tokensOutput, 100);
    assert.equal(record.costMicros, 700);
    assert.equal(record.slot, "worker");
    assert.equal(record.providerId, "faux");
    assert.equal(record.modelId, "m1");
  }
  const totals = h.store.usageTotalsForSession(launched.id);
  assert.equal(totals.requests, 5, "the worker's three requests, the reviewer's one and the note-writing call");
  assert.equal(totals.tokens.input, 100 + 110 + 120 + 90 + 500);
  assert.equal(totals.tokens.output, 20 + 20 + 30 + 10 + 100);
  assert.equal(totals.costMicros, 140 + 150 + 180 + 110 + 700);

  // What the worker's requests carried. The first two are the ordinary
  // conversation; every request from the handoff on is the fresh context.
  const requests = workerRequests(h.traceFile);
  assert.deepEqual(
    requests.map((record) => record.messages.map((message) => message.role)),
    [
      ["system", "user"],
      ["system", "user", "assistant", "user"],
      ["system", "user", "user", "user", "user"],
    ],
    "the third request carries the bootstrap, the note, the Session state and the instruction to continue",
  );
  assert.equal(
    JSON.stringify(requests[1]).includes(SENTINEL),
    true,
    "the old history was in the second request, so its absence later is meaningful",
  );
  const fresh = requests[2]!;
  assert.equal(JSON.stringify(fresh).includes(SENTINEL), false, "the old history is no longer in a request");
  assert.equal(JSON.stringify(fresh).includes("x".repeat(100)), false, "nor the draft it held");
  assert.equal(
    fresh.messages[1]!.text,
    "## Task\nDo the task.\n\nCarry out the task in /sandbox, then call submit_result with your summary, report and artifacts.",
    "the Session's opening is still first after the system prompt, byte for byte",
  );
  assert.equal(fresh.messages[2]!.text, `${HANDOFF_NOTE_HEADER}\n${NOTE}`, "the note, verbatim");
  assert.match(
    fresh.messages[3]!.text ?? "",
    new RegExp(`^${HANDOFF_STATE_HEADER.replace(/[[\]]/g, "\\$&")}\\nworkflow: one-shot\\nsession: ${launched.id}\\n`),
    "the Session state the Factory rendered",
  );
  assert.equal(fresh.messages[4]!.text, HANDOFF_CONTINUE_TEXT, "the fresh context ends with the instruction to continue");

  // One note-writing request, with the documented prompt and the whole
  // conversation (minus the Agent's own system prompt).
  const notes = noteRequests(h.traceFile);
  assert.equal(notes.length, 1, "one note-writing call");
  assert.equal(notes[0]!.messages[0]!.role, "system", "the handoff prompt is the writer's system prompt");
  assert.equal(notes[0]!.messages[0]!.text, undefined, "the trace never shows the system prompt's text");
  assert.equal(JSON.stringify(notes[0]).includes(SENTINEL), true, "the writer saw the old history (it wrote the note from it)");
  assert.equal(notes[0]!.provider, "faux");
  assert.equal(notes[0]!.model, "m1", "the Agent's own model wrote the note");

  // The note-writing call is not a turn of the Agent: no transcript entry, no
  // nudge, no extra worker request — the Workflow's own handoff went through.
  const entries = h.factory.transcript(launched.id, "worker", {}).entries;
  const handoffEntries = entries.filter((entry) => entry.handoffId !== undefined);
  assert.deepEqual(
    json(handoffEntries.map((entry) => `${entry.handoffId}:${entry.role}:${entry.source}:${entry.purpose}`)),
    [
      `cmp_${launched.id}_worker_1:user:factory:handoff-note`,
      `cmp_${launched.id}_worker_1:user:factory:handoff-state`,
      `cmp_${launched.id}_worker_1:user:factory:handoff-continue`,
    ],
    "the three handoff entries, marked with the handoff's id and the Factory as their source",
  );
  assert.equal(
    entries.filter((entry) => entry.purpose === "nudge").length,
    2,
    "two nudges — the note-writing call is no turn and earned no nudge",
  );
  assert.equal(
    entries.filter((entry) => entry.role === "assistant").length,
    3,
    "three worker turns: the two drafts and the submission (the note-writing call is not one)",
  );
  // The transcript keeps the whole history: every entry the handoff dropped
  // is still there, before the handoff entries.
  const draftEntry = entries.find(
    (entry) => entry.role === "assistant" && JSON.stringify(entry.message).includes(SENTINEL),
  );
  assert.ok(draftEntry !== undefined, "the dropped history is still in the transcript");
  assert.ok(
    draftEntry.seq < handoffEntries[0]!.seq,
    "the handoff entries come after the history they replaced",
  );
  assert.equal(
    entries.some((entry) => entry.role === "assistant" && JSON.stringify(entry.message).includes(NOTE)),
    false,
    "the note is not an assistant message: it is the Factory's own marked user message",
  );
  // The transmitted Session state is the transcript's handoff-state entry, in
  // full (the faux trace clips every message's text at 200 characters).
  const stateText = JSON.stringify(handoffEntries[1]!.message);
  assert.equal(
    stateText.includes("workflow: one-shot\\nsession: " + launched.id + "\\nstatus: worker_working (paused: no)"),
    true,
    `the state names the Workflow, the Session and its status: ${stateText}`,
  );
  assert.match(stateText, /agent: worker, role worker, agent agt_[0-9a-f]+/);
  assert.match(stateText, /plan: none/);
  assert.match(stateText, /subagents: none/);
  assert.match(stateText, /usage: \d+ tokens, \d+ micro-USD/);
  assert.match(stateText, /token budget: none/);
  assert.match(stateText, /at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  assert.equal(
    JSON.stringify(handoffEntries[0]!.message).includes(NOTE),
    true,
    "the transcript's note entry carries the note text",
  );

  // The daemon's own log line carries the numbers the API reports.
  assert.match(
    h.logs.join("\n"),
    new RegExp(
      `the worker context was compacted with handoff-restart \\(${row.tokensBefore} -> ${row.tokensAfter} tokens, ` +
        `budget ${PROMPT_BUDGET}, cost 700 micro-USD\\)`,
    ),
  );
});

test("a recovered Factory replays the fresh context from the transcript alone, and the note is neither written nor billed again", async (t) => {
  const dir = tempDir("pat-a-mat-handoff-recovery-");
  const home = path.join(dir, "home");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const traceFile = path.join(dir, "trace.jsonl");
  const scriptFile = path.join(dir, "faux-script.json");
  const submission = {
    toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "The work is done." } }],
    usage: { input: 120, output: 30 },
  };
  // The submission is the turn in flight when the Factory stops, and it is
  // scripted twice (once slowly): whichever of the two the recovered Agent
  // lands on, it submits.
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        worker: [
          { text: DRAFT, usage: { input: 100, output: 20 } },
          { text: DRAFT_TWO, usage: { input: 110, output: 20 } },
          { ...submission, delayMs: 1500 },
          submission,
        ],
        reviewer: [
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }], usage: { input: 90, output: 10 } },
        ],
        "worker:compaction": [{ text: NOTE, usage: { input: 500, output: 100 } }],
      },
    }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: scriptFile, [FAUX_TRACE_ENV]: traceFile };
  const logs: string[] = [];
  const first = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => logs.push(line) });
  first.providers.ensureBuiltinProviders();
  first.providers.putModel("faux", "m1", {
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
  const launched = await first.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: handoffBindings() as never,
  });
  // The handoff has happened (its compaction row is stored before the request
  // goes out) and the submission is in flight.
  await waitFor(
    "the handoff to be recorded",
    async () => (first.compactions(launched.id, "worker").length === 1 ? true : null),
    { timeoutMs: 30_000, intervalMs: 10 },
  );
  await first.close();
  assert.equal(store.getSession(launched.id)?.status, "worker_working", "a stopped Factory leaves the phase as it was");
  const usedBefore = store.usageTotalsForSession(launched.id);
  const requestsBefore = workerRequests(traceFile).length;
  assert.equal(store.listUsageRecords().filter((record) => record.requestKey.startsWith("aux:compaction:")).length, 1);

  // A new Factory on the same data directory recovers the Session.
  const recoveredLogs: string[] = [];
  const second = new Factory({ home, store, env, containers: fakeRuntime, log: (line) => recoveredLogs.push(line) });
  t.after(async () => {
    await second.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await second.recover();
  const done = await waitFor(
    "the recovered Session to complete",
    async () => {
      const row = store.getSession(launched.id);
      if (row === null) return null;
      if (row.status === "failed") {
        throw new Error(`the recovered Session failed: ${row.error ?? ""}\n${recoveredLogs.join("\n")}`);
      }
      return row.status === "completed" ? row : null;
    },
    { timeoutMs: 30_000, intervalMs: 20 },
  );
  assert.equal(done.status, "completed");

  // The recovered Agent replayed the fresh context: the request it made after
  // the restart carries the bootstrap, the note, the Session state and the
  // instruction to continue — and none of the history the handoff dropped.
  const requests = workerRequests(traceFile);
  assert.equal(
    requests.length,
    requestsBefore + 1,
    `one more worker request after the restart: ${JSON.stringify(requests.map((record) => record.request))}`,
  );
  const afterRestart = requests[requests.length - 1]!;
  assert.deepEqual(
    afterRestart.messages.map((message) => message.role),
    ["system", "user", "user", "user", "user"],
    "the recovered Agent's request is the fresh context, not the transcript it really holds",
  );
  assert.equal(JSON.stringify(afterRestart).includes(SENTINEL), false, "the old history is still out of the requests");
  assert.equal(afterRestart.messages[2]!.text, `${HANDOFF_NOTE_HEADER}\n${NOTE}`);
  assert.match(afterRestart.messages[3]!.text ?? "", /^\[session state: reported by the Factory at the handoff\]\n/);
  assert.equal(afterRestart.messages[4]!.text, HANDOFF_CONTINUE_TEXT);
  // The transcript still holds everything, and the recovery added no entry
  // that would move the boundary.
  const entries = second.transcript(launched.id, "worker", {}).entries;
  assert.equal(
    entries.some((entry) => entry.role === "assistant" && JSON.stringify(entry.message).includes(SENTINEL)),
    true,
    "the dropped history is still in the transcript",
  );
  assert.equal(
    entries.filter((entry) => entry.handoffId !== undefined).length,
    3,
    "still exactly one handoff: recovery replayed it, it did not make a new one",
  );
  // The note was not written again and not billed again.
  assert.equal(noteRequests(traceFile).length, 1, "the recovered Agent made no second note-writing call");
  assert.equal(second.compactions(launched.id, "worker").length, 1, "no second compaction record");
  const aux = store.listUsageRecords().filter((record) => record.requestKey.startsWith("aux:compaction:"));
  assert.deepEqual(json(aux.map((record) => record.requestKey)), [`aux:compaction:${launched.id}:worker:1:1`]);
  const usedAfter = store.usageTotalsForSession(launched.id);
  assert.equal(
    usedAfter.requests,
    usedBefore.requests + 2,
    "after the restart: the worker's submission and the reviewer's acceptance, nothing else",
  );
  assert.equal(
    usedAfter.tokens.input,
    usedBefore.tokens.input + 120 + 90,
    "only the recovered Agents' own requests were added; the note was counted once",
  );
  assert.equal(aux[0]!.tokensInput, 500, "the note's row is still the one 500-token row");
  // The key is what makes a replayed note-writing call free: recording it
  // again lands on the same row and is refused, so nothing is billed twice.
  const again = second.recordUsage({
    requestKey: `aux:compaction:${launched.id}:worker:1:1`,
    sessionId: launched.id,
    agentId: null,
    slot: "worker",
    providerId: "faux",
    modelId: "m1",
    tokens: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
  });
  assert.equal(again?.recorded, false, "the same key is never counted twice");
  assert.deepEqual(store.usageTotalsForSession(launched.id), usedAfter, "and the totals do not move");
});

test("a handoff note's usage counts towards the Session's token budget", async (t) => {
  const dir = tempDir("pat-a-mat-handoff-budget-");
  const h = harness(dir, { script: script({ "worker:compaction": [{ text: NOTE, usage: { input: 400, output: 50 } }] }) });
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);
  // The worker's first two answers use 120 + 130 = 250 tokens (under the
  // 400-token budget); the note-writing call adds 450 more.
  const launched = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    tokenBudget: 400,
    bindings: handoffBindings() as never,
  });
  const blocked = await waitForSession(
    h.store,
    launched.id,
    (session) => session.pauseReason === "token_budget" || session.status === "failed" || session.status === "completed",
    "the Session to be blocked on its token budget",
  );
  assert.equal(
    blocked.pauseReason,
    "token_budget",
    `the note's usage is what crossed the budget: ${JSON.stringify(h.store.usageTotalsForSession(launched.id))}\n${h.logs.join("\n")}`,
  );
  assert.equal(blocked.paused, true);
  const rows = h.store
    .listUsageRecords()
    .filter((record) => record.requestKey.startsWith(`aux:compaction:${launched.id}:worker:1:`));
  assert.deepEqual(json(rows.map((record) => record.requestKey)), [`aux:compaction:${launched.id}:worker:1:1`]);
  const agentOnly = h.store
    .listUsageRecords()
    .filter((record) => record.requestKey.startsWith("transcript:"))
    .reduce((sum, record) => sum + record.tokensInput + record.tokensOutput, 0);
  assert.equal(agentOnly, 250, "the Agents' own requests alone are under the 400-token budget");
  assert.ok(h.store.usageTotalsForSession(launched.id).tokens.total >= 700, "the note-writing call crossed it");
  // Terminate the Session so the harness's close does not leave it parked.
  await h.factory.abort(launched.id);
});

test("a note writer that fails leaves the request uncompacted and never fails the Session", async (t) => {
  const dir = tempDir("pat-a-mat-handoff-failing-note-");
  const h = harness(dir, {
    script: {
      agents: {
        worker: [
          { text: DRAFT, usage: { input: 100, output: 20 } },
          { text: DRAFT_TWO, usage: { input: 110, output: 20 } },
          { toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] },
        ],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
        // The note writer answers an error: the compaction fails.
        "worker:compaction": [{ stopReason: "error", errorMessage: "HTTP 503 Service Unavailable" }],
      },
    },
  });
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);
  const launched = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: handoffBindings() as never,
  });
  const done = await waitForSession(
    h.store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);
  // No compaction record, no usage row, and the request went out uncompacted.
  assert.deepEqual(h.factory.compactions(launched.id, "worker"), [], "a failed compaction writes no record");
  assert.equal(
    h.store.listUsageRecords().filter((record) => record.requestKey.startsWith("aux:compaction:")).length,
    0,
    "and bills nothing",
  );
  assert.match(
    h.logs.join("\n"),
    /the worker compaction with strategy handoff-restart failed, so the request goes out uncompacted/,
  );
  const requests = workerRequests(h.traceFile);
  assert.equal(requests.length, 3);
  assert.equal(
    JSON.stringify(requests[2]).includes(SENTINEL),
    true,
    "the third request still carried the full history: the handoff never happened",
  );
  assert.equal(
    h.factory.transcript(launched.id, "worker", {}).entries.some((entry) => entry.handoffId !== undefined),
    false,
    "and no handoff entry was recorded",
  );
});
