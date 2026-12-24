/**
 * Threshold-summary at the Factory level (ticket 27), without a daemon or
 * Podman: an in-process Factory with a fake ContainerRuntime, the real SQLite
 * store, the real transcripts and usage records, and faux turns that only call
 * control tools (so no Container ever starts).
 *
 * It proves what the seam-3 unit tests cannot:
 * - `threshold-summary` is registered in the **production** registry (the
 *   Factory is constructed with no `compactionStrategies` option), so a Slot
 *   can bind it and `GET /api/compaction-strategies` (the Factory's list)
 *   offers it with its option specs;
 * - its options (X, N) are validated at launch before anything exists
 *   (`400 invalid_compaction_option`, `400 compaction_model_required`), are
 *   persisted as the **effective** options on the Session's bindings (defaults
 *   filled in), survive a reopen of the store and a new Factory, and a child
 *   Workflow's Slot inherits them by Slot id or Role;
 * - a Session crossing X% compacts with strategy `threshold-summary`: one
 *   summary note is what the next request carries (the faux trace), the
 *   transcript keeps the whole history, the compaction log has the token
 *   estimates, the model and the cost, and the compaction model's usage is a
 *   durable `aux:compaction:…` row that rolls up into the Session and counts
 *   towards its token budget;
 * - a context that is over the budget but below X% is left unchanged with no
 *   compaction-model call (`overBudget: true`, no usage row, no usage key);
 * - a compaction model that answers an error leaves the request uncompacted
 *   and the Session still completes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Type } from "typebox";

import { FAUX_SCRIPT_ENV, FAUX_TRACE_ENV, type FauxTraceRecord } from "../src/models/faux.ts";
import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore, type SessionRow } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { Factory } from "../src/sessions/manager.ts";
import type { ControlToolSpec } from "../src/sessions/control-tools.ts";
import type { WorkflowDefinition } from "../src/workflows/types.ts";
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
    throw new Error("the threshold-summary factory tests only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

/** The pinned window: the measured opening request plus room for the first long turn, not for the second. */
const OPENING = await measureOpening();
const { contextWindow: CONTEXT_WINDOW, maxTokens: MAX_OUTPUT, promptBudget: PROMPT_BUDGET } = windowAbove(
  OPENING,
  THIRD_REQUEST_OVER,
);

/**
 * The script: a long text turn (so the nudge makes the second request cross
 * the budget), a second text turn (the third request crosses it again if not
 * compacted), the submission, the reviewer's acceptance and the compaction
 * model's own turns under `worker:compaction`.
 */
function script(extra: Record<string, unknown> = {}): unknown {
  return {
    agents: {
      worker: [
        { text: "Draft. " + "x".repeat(8000), usage: { input: 100, output: 20 } },
        { text: "Almost. " + "y".repeat(4000), usage: { input: 110, output: 20 } },
        {
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "The work is done." } }],
          usage: { input: 120, output: 30 },
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }], usage: { input: 90, output: 10 } },
      ],
      // The compaction model's own turns (ticket 26): the faux script key is
      // `<slot>:compaction`.
      "worker:compaction": [
        { text: "COMPACTION-NOTE-ONE the worker drafted the report", usage: { input: 400, output: 50 } },
        { text: "COMPACTION-NOTE-TWO the worker is about to submit", usage: { input: 400, output: 50 } },
        { text: "COMPACTION-NOTE-THREE", usage: { input: 400, output: 50 } },
      ],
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
}

function harness(
  dir: string,
  options: { env?: NodeJS.ProcessEnv; script?: unknown; workflows?: readonly WorkflowDefinition<never>[] } = {},
): Harness {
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
    ...options.env,
  };
  const factory = new Factory({
    home,
    store,
    env,
    containers: fakeRuntime,
    log: (line) => logs.push(line),
    ...(options.workflows === undefined ? {} : { workflows: options.workflows as never }),
  });
  return { factory, home, store, logs, traceFile };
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
function pinFauxModel(factory: Factory, pin: { contextWindow?: number; maxTokens?: number } = {}): void {
  factory.providers.ensureBuiltinProviders();
  factory.providers.putModel("faux", "m1", {
    contextWindow: pin.contextWindow ?? CONTEXT_WINDOW,
    maxTokens: pin.maxTokens ?? MAX_OUTPUT,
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

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test("threshold-summary is in the production registry, its options validate at launch, and the resolved binding persists", async (t) => {
  const dir = tempDir("pat-a-mat-threshold-validate-");
  // No compactionStrategies option: the production registry must hold it.
  const h = harness(dir);
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);

  // The strategy list the API serves is the Factory's own list.
  const list = h.factory.compactionStrategyList();
  const summary = list.strategies.find((entry) => entry.name === "threshold-summary");
  assert.ok(summary !== undefined, `threshold-summary must be registered in production: ${list.strategies.map((s) => s.name).join(", ")}`);
  assert.equal(summary.requiresModel, true);
  assert.deepEqual(json(summary.options), [
    {
      name: "thresholdPercent",
      description: summary.options[0]?.description,
      default: 80,
      min: 1,
      max: 99,
    },
    {
      name: "oldestPercent",
      description: summary.options[1]?.description,
      default: 50,
      min: 1,
      max: 99,
    },
  ]);
  assert.equal(list.default, "truncation");
  assert.deepEqual(list.strategies.find((entry) => entry.name === "truncation")?.options, []);

  const refuse = async (
    compaction: unknown,
    code: string,
    pattern: RegExp,
    extraBindings: Record<string, unknown> = {},
  ): Promise<void> => {
    await assert.rejects(
      async () =>
        await h.factory.launch({
          prompt: "Do the task.",
          model: "faux/m1",
          workflow: "one-shot",
          bindings: { worker: { definition: "worker", compaction }, ...extraBindings } as never,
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

  // An unknown strategy is refused with the list of what is registered (the
  // SPEC's four are all registered since ticket 29, so this one is no strategy).
  await refuse(
    { strategy: "no-such-strategy" },
    "unknown_compaction_strategy",
    /it registers "truncation", "threshold-summary", "triage-walk", "handoff-restart"$/,
  );
  // A strategy that needs a model and has none.
  await refuse({ strategy: "threshold-summary" }, "compaction_model_required", /give bindings\.worker\.compaction\.model/);
  // A strategy that needs a model and has none, even with valid options: the option check runs first.
  await refuse(
    { strategy: "threshold-summary", options: { thresholdPercent: 0 } },
    "invalid_compaction_option",
    /Slot "worker": the threshold-summary Compaction strategy's option thresholdPercent must be a whole number between 1 and 99, got 0/,
  );
  // Options: out of range, non-whole, unknown name, and options on a strategy with none.
  await refuse(
    { strategy: "threshold-summary", model: "faux/m1", options: { thresholdPercent: 100 } },
    "invalid_compaction_option",
    /option thresholdPercent must be a whole number between 1 and 99, got 100/,
  );
  await refuse(
    { strategy: "threshold-summary", model: "faux/m1", options: { oldestPercent: 0 } },
    "invalid_compaction_option",
    /option oldestPercent must be a whole number between 1 and 99, got 0/,
  );
  await refuse(
    { strategy: "threshold-summary", model: "faux/m1", options: { oldestPercent: 50.5 } },
    "invalid_compaction_option",
    /option oldestPercent must be a whole number between 1 and 99, got 50\.5/,
  );
  await refuse(
    { strategy: "threshold-summary", model: "faux/m1", options: { bogus: 1 } },
    "invalid_compaction_option",
    /has no option "bogus": it accepts thresholdPercent, oldestPercent/,
  );
  await refuse(
    { strategy: "truncation", options: { thresholdPercent: 50 } },
    "invalid_compaction_option",
    /the truncation Compaction strategy has no option "thresholdPercent": it takes no options/,
  );
  // Options without a strategy name mean the default strategy, which takes none.
  await refuse({ options: { thresholdPercent: 50 } }, "invalid_compaction_option", /the truncation Compaction strategy has no option/);
  // A compaction model that cannot be resolved is still the model error, after valid options.
  await refuse(
    { strategy: "threshold-summary", model: "not-a-model", options: { thresholdPercent: 50 } },
    "unsupported_model",
    /must look like/,
  );
  // Nothing was created by any of the refusals.
  assert.deepEqual(h.store.listSessions(), [], "a refused launch leaves no Session behind");
  assert.equal(fs.existsSync(path.join(h.home, "sessions")), false, "and no Sandbox directory");

  // A launch with defaults: the effective options are persisted on the Session.
  const plain = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: {
      worker: { definition: "worker", compaction: { strategy: "threshold-summary", model: "faux/m1" } },
      reviewer: { definition: "reviewer" },
    },
  });
  assert.deepEqual(json(plain.bindings.map((binding) => binding.compaction)), [
    { strategy: "threshold-summary", model: "faux/m1", options: { thresholdPercent: 80, oldestPercent: 50 } },
    { strategy: "truncation", model: null, options: {} },
  ]);
  const done = await waitForSession(
    h.store,
    plain.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);

  // The resolved options are stored, and survive reading the database again.
  const reopened = new FactoryStore(path.join(h.home, "factory.db"));
  try {
    const row = reopened.getSession(plain.id);
    assert.ok(row !== null);
    assert.deepEqual(json(row.bindings.map((binding) => binding.compaction)), [
      { strategy: "threshold-summary", model: "faux/m1", options: { thresholdPercent: 80, oldestPercent: 50 } },
      { strategy: "truncation", model: null, options: {} },
    ]);
  } finally {
    reopened.close();
  }
  // A new Factory on the same data directory reports the same binding.
  await h.factory.close();
  const second = new Factory({ home: h.home, store: h.store, env: { ...process.env, [FAUX_SCRIPT_ENV]: path.join(dir, "faux-script.json") }, containers: fakeRuntime });
  try {
    assert.deepEqual(json(second.getSession(plain.id).bindings[0]?.compaction), {
      strategy: "threshold-summary",
      model: "faux/m1",
      options: { thresholdPercent: 80, oldestPercent: 50 },
    });
  } finally {
    await second.close();
  }
});

test("a Session crossing the threshold compacts with threshold-summary: the note is sent, the transcript keeps everything, the cost rolls up", async (t) => {
  const dir = tempDir("pat-a-mat-threshold-factory-");
  const h = harness(dir);
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);
  const launched = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: {
      worker: {
        definition: "worker",
        compaction: {
          strategy: "threshold-summary",
          model: "faux/m1",
          options: { thresholdPercent: 80, oldestPercent: 40 },
        },
      },
      reviewer: { definition: "reviewer" },
    },
  });
  assert.deepEqual(json(launched.bindings[0]?.compaction), {
    strategy: "threshold-summary",
    model: "faux/m1",
    options: { thresholdPercent: 80, oldestPercent: 40 },
  });
  const done = await waitForSession(
    h.store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);

  // One compaction: the third request crossed the budget.
  const compactions = h.factory.compactions(launched.id, "worker");
  assert.equal(compactions.length, 1, `compactions: ${JSON.stringify(compactions)}`);
  const first = compactions[0]!;
  assert.equal(first.id, `cmp_${launched.id}_worker_1`);
  assert.equal(first.seq, 1);
  assert.equal(first.request, 3, "the third request is the one over the budget");
  assert.equal(first.strategy, "threshold-summary");
  assert.equal(first.compactionModel, "faux/m1");
  assert.equal(first.budget, PROMPT_BUDGET);
  assert.ok(first.tokensBefore > PROMPT_BUDGET, `${first.tokensBefore} > ${first.budget}`);
  assert.ok(first.tokensAfter <= PROMPT_BUDGET, `${first.tokensAfter} <= ${first.budget}`);
  assert.equal(first.overBudget, false);
  assert.equal(first.notes, "summarised the oldest 40% of the history (1 message) into one note");
  assert.equal(first.usageKey, `aux:compaction:${launched.id}:worker:1`);
  // One compaction-model call: 400 input + 50 output tokens at 1/2 micro-USD.
  assert.equal(first.costMicros, 500);

  // The usage row is durable under its deterministic key and rolls up.
  const aux = h.store.listUsageRecords().filter((row) => row.requestKey.startsWith("aux:compaction:"));
  assert.deepEqual(json(aux.map((row) => row.requestKey)), [`aux:compaction:${launched.id}:worker:1:1`]);
  assert.equal(aux[0]?.tokensInput, 400);
  assert.equal(aux[0]?.tokensOutput, 50);
  assert.equal(aux[0]?.costMicros, 500);
  assert.equal(aux[0]?.slot, "worker");
  const totals = h.store.usageTotalsForSession(launched.id);
  // The Agent's four requests plus the compaction model's one.
  assert.equal(totals.requests, 5);
  assert.equal(totals.tokens.input, 100 + 110 + 120 + 90 + 400);
  assert.equal(totals.tokens.output, 20 + 20 + 30 + 10 + 50);
  assert.equal(totals.costMicros, 140 + 150 + 180 + 110 + 500);
  assert.ok(totals.costMicros >= (aux[0]?.costMicros ?? 0), "the compaction model's cost is part of the Session's");

  // The faux trace: the third worker request carried the summary note (and not
  // the turn it replaced); the compaction model's own request carried the one
  // summarised message.
  const trace = readTraceFile(h.traceFile);
  const workerRequests = trace.filter((record) => record.slot === "worker");
  assert.equal(workerRequests.length, 3, "three worker requests");
  assert.deepEqual(
    workerRequests.map((record) => record.messages.map((message) => message.role)),
    [
      ["system", "user"],
      ["system", "user", "assistant", "user"],
      ["system", "user", "user", "user", "assistant", "user"],
    ],
    "the third request carries the note in place of the first turn",
  );
  const third = workerRequests[2]!;
  const note = third.messages.find((message) => message.role === "user" && (message.text ?? "").startsWith("[compaction summary: "));
  assert.ok(note !== undefined, `the third request carries the note: ${JSON.stringify(third.messages)}`);
  assert.equal(
    note.text,
    "[compaction summary: the oldest 40% of the history (1 message)]\nCOMPACTION-NOTE-ONE the worker drafted the report",
  );
  assert.equal(
    third.messages.some((message) => (message.text ?? "").startsWith("Draft. ")),
    false,
    "the summarised turn is not carried",
  );
  assert.equal(
    third.messages.some((message) => (message.text ?? "").includes("Almost.")),
    true,
    "the newest turn is carried",
  );
  const compactionRequests = trace.filter((record) => record.slot === "worker:compaction");
  assert.equal(compactionRequests.length, 1, "exactly one compaction-model request");
  assert.deepEqual(
    compactionRequests[0]?.messages.map((message) => message.role),
    ["system", "assistant"],
    "the compaction model was handed its instruction and exactly the one summarised turn (never the bootstrap)",
  );
  assert.match(compactionRequests[0]?.messages[1]?.text ?? "", /^Draft\. x+$/);

  // The transcript keeps the whole history: the 8 000-character turn and the nudge are still there.
  const entries = h.factory.transcript(launched.id, "worker", {}).entries;
  const assistantTexts = entries
    .filter((entry) => entry.role === "assistant")
    .map((entry) => (entry as unknown as { message: { content: Array<{ type?: string; text?: string }> } }).message)
    .flatMap((message) => (message.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? ""));
  assert.ok(assistantTexts.some((text) => text.startsWith("Draft. ") && text.length > 8000), "the full first turn is in the transcript");
  assert.equal(
    entries.some((entry) => JSON.stringify(entry.message).includes("[compaction summary: ")),
    false,
    "the summary note is in the request only, never in the transcript",
  );

  // The daemon's own log line carries the numbers the API reports.
  const line = new RegExp(
    `the worker context was compacted with threshold-summary \\(${first.tokensBefore} -> ${first.tokensAfter} tokens, ` +
      `budget ${PROMPT_BUDGET}, compaction model faux/m1, cost 500 micro-USD\\)`,
  );
  assert.match(h.logs.join("\n"), line);
});

test("a compaction model's usage counts towards the Session's token budget", async (t) => {
  const dir = tempDir("pat-a-mat-threshold-budget-");
  const h = harness(dir);
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);
  // The budget is crossed by the compaction model's own call: the worker's
  // first two answers use 120 + 130 = 250 tokens (under the 400-token budget),
  // and the compaction call at the third request adds 400 + 50 more.
  const launched = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    tokenBudget: 400,
    bindings: {
      worker: {
        definition: "worker",
        compaction: { strategy: "threshold-summary", model: "faux/m1", options: { thresholdPercent: 80, oldestPercent: 40 } },
      },
    },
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
    `the compaction's usage is what crossed the budget: ${JSON.stringify(h.store.usageTotalsForSession(launched.id))}\n${h.logs.join("\n")}`,
  );
  assert.equal(blocked.paused, true);
  assert.ok(
    h.store.listUsageRecords().some((row) => row.requestKey === `aux:compaction:${launched.id}:worker:1:1`),
    "the compaction model's usage row is recorded",
  );
  const agentOnly = h.store
    .listUsageRecords()
    .filter((row) => row.requestKey.startsWith("transcript:"))
    .reduce((sum, row) => sum + row.tokensInput + row.tokensOutput, 0);
  assert.equal(agentOnly, 250, "the Agents' own requests alone are under the 400-token budget");
  assert.ok(h.store.usageTotalsForSession(launched.id).tokens.total >= 700, "the compaction call's tokens crossed it");
});

test("a context over the budget but below X% is left unchanged with no compaction-model call, and the log says so", async (t) => {
  const dir = tempDir("pat-a-mat-threshold-below-");
  // The worker's second request is about 1 200 tokens over the opening. The
  // budget is 600 over it and 99% of the window about 1 550 over it, so that
  // request is over the budget and under X%.
  const pin = windowAbove(OPENING, 600);
  const h = harness(dir, {
    script: {
      agents: {
        worker: [
          { text: "Draft. " + "x".repeat(4300), usage: { input: 100, output: 20 } },
          {
            toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "The work is done." } }],
            usage: { input: 120, output: 30 },
          },
        ],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }], usage: { input: 90, output: 10 } }],
        "worker:compaction": [{ text: "THIS NOTE MUST NOT BE MADE", usage: { input: 400, output: 50 } }],
      },
    },
  });
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory, pin);
  const launched = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: {
      worker: {
        definition: "worker",
        compaction: { strategy: "threshold-summary", model: "faux/m1", options: { thresholdPercent: 99, oldestPercent: 40 } },
      },
    },
  });
  const done = await waitForSession(
    h.store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);
  const compactions = h.factory.compactions(launched.id, "worker");
  assert.equal(compactions.length, 1, "the framework asked the strategy once (the second request was over the budget)");
  const entry = compactions[0]!;
  assert.equal(entry.strategy, "threshold-summary");
  assert.equal(entry.compactionModel, "faux/m1");
  assert.equal(entry.budget, pin.promptBudget);
  assert.ok(entry.tokensBefore > pin.promptBudget, `${entry.tokensBefore} is over the budget`);
  assert.ok(entry.tokensBefore < 0.99 * pin.contextWindow, `${entry.tokensBefore} is below 99% of the window`);
  assert.equal(entry.tokensAfter, entry.tokensBefore, "the context was left unchanged");
  assert.equal(entry.overBudget, true, "the request went out over the budget anyway");
  assert.match(entry.notes ?? "", new RegExp(`^below the 99% threshold \\(\\d+ of ${pin.contextWindow} tokens\\): the context was left unchanged$`));
  // No model call: no cost, no usage key, no usage row, no compaction-model request.
  assert.equal(entry.costMicros, null);
  assert.equal(entry.usageKey, null);
  assert.deepEqual(
    h.store.listUsageRecords().filter((row) => row.requestKey.startsWith("aux:compaction:")),
    [],
  );
  assert.deepEqual(
    readTraceFile(h.traceFile).filter((record) => record.slot === "worker:compaction"),
    [],
    "the compaction model was never called",
  );
});

test("a compaction model that answers an error leaves the request uncompacted and the Session still completes", async (t) => {
  const dir = tempDir("pat-a-mat-threshold-model-error-");
  const h = harness(dir, {
    script: script({
      "worker:compaction": [{ stopReason: "error", errorMessage: "compaction model down" }],
    }),
  });
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);
  const launched = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: {
      worker: {
        definition: "worker",
        compaction: { strategy: "threshold-summary", model: "faux/m1", options: { thresholdPercent: 80, oldestPercent: 40 } },
      },
    },
  });
  const done = await waitForSession(
    h.store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);
  assert.deepEqual(h.factory.compactions(launched.id, "worker"), [], "a failed compaction logs nothing");
  assert.deepEqual(
    h.store.listUsageRecords().filter((row) => row.requestKey.startsWith("aux:compaction:")),
    [],
    "a failed compaction bills nothing",
  );
  assert.match(
    h.logs.join("\n"),
    /the worker compaction with strategy threshold-summary failed, so the request goes out uncompacted: the compaction model faux\/m1 answered error: compaction model down/,
  );
  // The third worker request went out uncompacted: the full history, no note.
  const workerRequests = readTraceFile(h.traceFile).filter((record) => record.slot === "worker");
  assert.equal(workerRequests.length, 3);
  const third = workerRequests[2]!;
  assert.equal(
    third.messages.some((message) => (message.text ?? "").includes("[compaction summary: ")),
    false,
    "no note was added",
  );
  assert.ok(third.messages.some((message) => (message.text ?? "").startsWith("Draft. ")), "the whole history went out");
});

test("a child Workflow's Slot inherits the Session's compaction binding, options included", async (t) => {
  const dir = tempDir("pat-a-mat-threshold-inherit-");
  const CHECK_TOOLS: readonly ControlToolSpec[] = [
    {
      name: "writer_done",
      label: "Writer Done",
      description: "Hand the draft to the critic.",
      roles: ["worker"],
      parameters: Type.Object({ note: Type.String() }),
      accepted: "The draft is handed to the critic.",
    },
    {
      name: "critic_ok",
      label: "Critic OK",
      description: "Accept the draft.",
      roles: ["reviewer"],
      parameters: Type.Object({ verdict: Type.String() }),
      accepted: "The draft is accepted.",
    },
  ];
  const child: WorkflowDefinition<never> = {
    name: "threshold-child",
    title: "Threshold child: a writer and a critic that reviews the draft.",
    slots: [
      { id: "writer", role: "worker", name: "Writer", overlay: "read-only" },
      { id: "critic", role: "reviewer", name: "Critic", overlay: "scratch", notes: "critic" },
    ],
    controlTools: CHECK_TOOLS,
    initialState: "writer_working",
    initialData: () => undefined as never,
    states: {
      writer_working: {
        kind: "agent",
        slot: "writer",
        legal: ["writer_done"],
        opening: ({ prompt }: { prompt: string }) => ({ purpose: "task", text: `Draft this: ${prompt}` }),
        transition: () => "critic_review",
      },
      critic_review: {
        kind: "agent",
        slot: "critic",
        legal: ["critic_ok"],
        opening: () => ({ purpose: "task", text: "Review the draft." }),
        transition: () => "completed",
      },
      completed: { kind: "terminal", outcome: "completed" },
      failed: { kind: "terminal", outcome: "failed" },
      aborted: { kind: "terminal", outcome: "aborted" },
    },
  } as unknown as WorkflowDefinition<never>;

  const agents = {
    orchestrator: [
      {
        toolCalls: [
          { name: "propose_subagent", arguments: { subagents: [{ workflow: "threshold-child", brief: "review the draft" }] } },
        ],
      },
      {
        toolCalls: [
          { name: "submit_result", arguments: { summary: "child ran", report: "The threshold child ran." } },
        ],
      },
    ],
    reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] }],
    // The Session's reviewer binding carries threshold-summary; the root
    // reviewer opens with it, so its compaction model needs turns too.
    "reviewer:compaction": [{ text: "ROOT REVIEWER SUMMARY", usage: { input: 400, output: 50 } }],
    "sa-1.writer": [{ toolCalls: [{ name: "writer_done", arguments: { note: "draft ready" } }] }],
    // The child's critic inherits the Session's reviewer binding by Role:
    // its first turn is a long text (so the second request is over budget).
    "sa-1.critic": [
      { text: "Critique. " + "c".repeat(8000), usage: { input: 100, output: 20 } },
      { toolCalls: [{ name: "critic_ok", arguments: { verdict: "good" } }], usage: { input: 120, output: 30 } },
    ],
    "sa-1.critic:compaction": [{ text: "CHILD CRITIC SUMMARY", usage: { input: 400, output: 50 } }],
  };
  const h = harness(dir, { workflows: [child], script: { agents } });
  await closeHarness(t, h, dir);
  // The critic's second request carries its 8 000-character turn: it is over.
  const criticOpening = await measureOpening({
    agent: "sa-1.critic",
    workflow: "multi-task",
    prompt: "Run the child.",
    workflows: [child],
    script: { ...agents, "sa-1.critic": [agents["sa-1.critic"][1]] },
  });
  pinFauxModel(h.factory, windowAbove(criticOpening, 1000));
  const launched = await h.factory.launch({
    prompt: "Run the child.",
    model: "faux/m1",
    workflow: "multi-task",
    autoApproveFinal: true,
    bindings: {
      orchestrator: { definition: "orchestrator" },
      reviewer: {
        definition: "reviewer",
        compaction: {
          strategy: "threshold-summary",
          model: "faux/m1",
          options: { thresholdPercent: 70, oldestPercent: 25 },
        },
      },
    },
  });
  const done = await waitForSession(
    h.store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the multi-task Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);
  const subagent = h.factory.getSession(launched.id).subagents[0];
  assert.ok(subagent !== undefined, "the child Subagent ran");
  // The child's `critic` has no Session binding of its own Slot id, so it
  // inherits the Session's reviewer binding by Role — strategy, model and
  // effective options.
  assert.deepEqual(json(subagent.bindings.map((binding) => `${binding.slot}:${binding.compaction.strategy}:${binding.compaction.model}`)), [
    "writer:truncation:null",
    "critic:threshold-summary:faux/m1",
  ]);
  assert.deepEqual(json(subagent.bindings[1]?.compaction), {
    strategy: "threshold-summary",
    model: "faux/m1",
    options: { thresholdPercent: 70, oldestPercent: 25 },
  });

  // The inherited options are what the child's critic compacted with.
  const compactions = h.factory.compactions(launched.id, "sa-1.critic");
  assert.ok(compactions.length >= 1, `the child critic compacted: ${JSON.stringify(compactions)}\n${h.logs.join("\n")}`);
  const entry = compactions[0]!;
  assert.equal(entry.strategy, "threshold-summary");
  assert.equal(entry.compactionModel, "faux/m1");
  assert.equal(entry.agentId, subagent.agents.find((agent) => agent.slot === "sa-1.critic")?.id ?? null);
  assert.ok(entry.tokensAfter <= entry.budget, "the child's request fit the budget");
  assert.equal(entry.notes, "summarised the oldest 25% of the history (1 message) into one note");
  assert.equal(entry.costMicros, 500);
  assert.equal(entry.usageKey, `aux:compaction:${launched.id}:sa-1.critic:1`);
  assert.ok(
    h.store.listUsageRecords().some((row) => row.requestKey === `aux:compaction:${launched.id}:sa-1.critic:1:1`),
    "the child's compaction model usage is a durable row of the Session",
  );
  // The child's request after the compaction carried its summary note.
  const childRequests = readTraceFile(h.traceFile).filter((record) => record.slot === "sa-1.critic");
  const afterNote = childRequests.some((record) =>
    record.messages.some((message) => (message.text ?? "").includes("[compaction summary: the oldest 25% of the history (1 message)]\nCHILD CRITIC SUMMARY")),
  );
  assert.equal(afterNote, true, `the child's compacted request carried its note: ${JSON.stringify(childRequests.map((r) => r.messages.map((m) => m.role)))}`);
});
