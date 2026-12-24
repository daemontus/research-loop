/**
 * `triage-walk` at the Factory level (ticket 28), without a daemon or Podman:
 * an in-process Factory with a fake ContainerRuntime, the real SQLite store,
 * the real transcripts, usage records and compaction log, and faux turns that
 * only call control tools (so no Container ever starts).
 *
 * It proves what the seam-3 unit tests cannot:
 * - `triage-walk` is in the **production** registry (the Factory is
 *   constructed with no `compactionStrategies` option), `GET
 *   /api/compaction-strategies` (the Factory's list) offers it with its
 *   `windowSize` spec, and a Slot can bind it;
 * - its option is validated at launch before anything exists (`400
 *   invalid_compaction_option`), needs a compaction model (`400
 *   compaction_model_required`), and the resolved binding persists the
 *   effective options on the Session and survives reopening the store;
 * - a Session crossing its budget compacts with strategy `triage-walk`: two
 *   window calls carry the same cached prefix and different questions, their
 *   decisions are applied to what the next request carries, the transcript
 *   keeps everything, the compaction row sums the cost of both calls, and the
 *   usage rows are durable deterministic `aux:compaction:…:1:1` / `:2` rows;
 * - the compaction model's usage counts towards the Session's token budget;
 * - re-running the same compaction through the Factory's `recordUsage` lands
 *   on the same per-window keys and bills nothing twice;
 * - a compaction model that answers an error leaves the request uncompacted
 *   and the Session still completes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ContainerRuntime } from "../src/container/types.ts";
import { FAUX_SCRIPT_ENV, FAUX_TRACE_ENV, type FauxTraceRecord } from "../src/models/faux.ts";
import {
  contextBudgetFor,
  createCompactionProvider,
  estimateMessagesTokens,
  triageWalkEntry,
} from "../src/compaction/index.ts";
import type { CompactionModelSpec } from "../src/compaction/index.ts";
import { FactoryStore, type SessionRow } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { Factory } from "../src/sessions/manager.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";
import { THIRD_REQUEST_OVER, measureOpening, windowAbove } from "./helpers/opening-size.ts";
import {
  assistantMessage,
  FauxCompactionModel,
  toolResultMessage,
  userMessage,
} from "./helpers/compaction.ts";
import type { Message } from "@earendil-works/pi-ai";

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
    throw new Error("the triage-walk factory tests only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

/** The pinned window: the measured opening request plus room for the first long turn, not for the second. */
const { contextWindow: CONTEXT_WINDOW, maxTokens: MAX_OUTPUT, promptBudget: PROMPT_BUDGET } = windowAbove(
  await measureOpening(),
  THIRD_REQUEST_OVER,
);

/** The two windows' answers: 4 interactions with windowSize 2 → (i0, i1) then (i2, i3). */
const WINDOW_ONE_ANSWER = JSON.stringify({
  decisions: [
    {
      id: "i0",
      decision: "summarize",
      summary: "TRIAGE-SUMMARY-ONE the worker drafted the report and will submit it",
    },
    { id: "i1", decision: "drop" },
  ],
});
const WINDOW_TWO_ANSWER = JSON.stringify({
  decisions: [
    { id: "i2", decision: "keep" },
    { id: "i3", decision: "keep" },
  ],
});

/**
 * The script: a long text turn (so the third request is over the
 * budget), a second text turn, the submission, the reviewer's acceptance and
 * the compaction model's own turns under `worker:compaction` — one per window.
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
      "worker:compaction": [
        { text: WINDOW_ONE_ANSWER, usage: { input: 400, output: 50 } },
        { text: WINDOW_TWO_ANSWER, usage: { input: 400, output: 50 } },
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
  const factory = new Factory({
    home,
    store,
    env,
    containers: fakeRuntime,
    log: (line) => logs.push(line),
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

/** The compaction model's two window questions from the trace. */
function compactionTrace(traceFile: string): FauxTraceRecord[] {
  return readTraceFile(traceFile).filter((record) => record.slot === "worker:compaction");
}

test("triage-walk is in the production registry, its windowSize option validates at launch, and the resolved binding persists", async (t) => {
  const dir = tempDir("pat-a-mat-triage-validate-");
  // No compactionStrategies option: the production registry must hold it.
  const h = harness(dir);
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);

  // The strategy list the API serves is the Factory's own list.
  const list = h.factory.compactionStrategyList();
  const triage = list.strategies.find((entry) => entry.name === "triage-walk");
  assert.ok(
    triage !== undefined,
    `triage-walk must be registered in production: ${list.strategies.map((s) => s.name).join(", ")}`,
  );
  assert.equal(triage.requiresModel, true);
  assert.deepEqual(json(triage.options), [
    {
      name: "windowSize",
      description: triage.options[0]?.description,
      default: 20,
      min: 1,
      max: 200,
    },
  ]);
  assert.match(triage.options[0]?.description ?? "", /interactions/);
  assert.match(triage.description, /cached prefix/);
  assert.equal(list.default, "truncation");
  assert.deepEqual(list.strategies.map((entry) => entry.name), [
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

  // A strategy that needs a model and has none.
  await refuse({ strategy: "triage-walk" }, "compaction_model_required", /give bindings\.worker\.compaction\.model/);
  // Its windowSize option: out of range, non-whole, unknown name — options checked before the model.
  await refuse(
    { strategy: "triage-walk", options: { windowSize: 0 } },
    "invalid_compaction_option",
    /Slot "worker": the triage-walk Compaction strategy's option windowSize must be a whole number between 1 and 200, got 0/,
  );
  await refuse(
    { strategy: "triage-walk", model: "faux/m1", options: { windowSize: 201 } },
    "invalid_compaction_option",
    /option windowSize must be a whole number between 1 and 200, got 201/,
  );
  await refuse(
    { strategy: "triage-walk", model: "faux/m1", options: { windowSize: 2.5 } },
    "invalid_compaction_option",
    /option windowSize must be a whole number between 1 and 200, got 2\.5/,
  );
  await refuse(
    { strategy: "triage-walk", model: "faux/m1", options: { thresholdPercent: 80 } },
    "invalid_compaction_option",
    /has no option "thresholdPercent": it accepts windowSize/,
  );
  await refuse(
    { strategy: "triage-walk", model: "not-a-model" },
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
      worker: { definition: "worker", compaction: { strategy: "triage-walk", model: "faux/m1" } },
      reviewer: { definition: "reviewer" },
    },
  });
  assert.deepEqual(json(plain.bindings.map((binding) => binding.compaction)), [
    { strategy: "triage-walk", model: "faux/m1", options: { windowSize: 20 } },
    { strategy: "truncation", model: null, options: {} },
  ]);
  const done = await waitForSession(
    h.store,
    plain.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);

  // The resolved options survive reading the database again and a new Factory.
  const reopened = new FactoryStore(path.join(h.home, "factory.db"));
  try {
    const row = reopened.getSession(plain.id);
    assert.ok(row !== null);
    assert.deepEqual(json(row.bindings[0]?.compaction), {
      strategy: "triage-walk",
      model: "faux/m1",
      options: { windowSize: 20 },
    });
  } finally {
    reopened.close();
  }
  await h.factory.close();
  const second = new Factory({
    home: h.home,
    store: h.store,
    env: { ...process.env, [FAUX_SCRIPT_ENV]: path.join(dir, "faux-script.json") },
    containers: fakeRuntime,
  });
  try {
    assert.deepEqual(json(second.getSession(plain.id).bindings[0]?.compaction), {
      strategy: "triage-walk",
      model: "faux/m1",
      options: { windowSize: 20 },
    });
  } finally {
    await second.close();
  }

  // An explicit windowSize is persisted as the effective option.
  const explicitDir = tempDir("pat-a-mat-triage-explicit-");
  const h2 = harness(explicitDir);
  await closeHarness(t, h2, explicitDir);
  pinFauxModel(h2.factory);
  const explicit = await h2.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: {
      worker: {
        definition: "worker",
        compaction: { strategy: "triage-walk", model: "faux/m1", options: { windowSize: 2 } },
      },
    },
  });
  assert.deepEqual(json(explicit.bindings[0]?.compaction), {
    strategy: "triage-walk",
    model: "faux/m1",
    options: { windowSize: 2 },
  });
  await waitForSession(
    h2.store,
    explicit.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the explicit-option Session to finish",
  );
});

test("a Session crossing its budget compacts with triage-walk: two window calls share the cached prefix, the decisions are applied, the cost sums", async (t) => {
  const dir = tempDir("pat-a-mat-triage-factory-");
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
        compaction: { strategy: "triage-walk", model: "faux/m1", options: { windowSize: 2 } },
      },
      reviewer: { definition: "reviewer" },
    },
  });
  const done = await waitForSession(
    h.store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);

  // One compaction row, from the third worker request: four interactions
  // (draft, nudge, almost, nudge) in two windows of two.
  const compactions = h.factory.compactions(launched.id, "worker");
  assert.equal(compactions.length, 1, `compactions: ${JSON.stringify(compactions)}`);
  const first = compactions[0]!;
  assert.equal(first.id, `cmp_${launched.id}_worker_1`);
  assert.equal(first.seq, 1);
  assert.equal(first.request, 3, "the third request is the one over the budget");
  assert.equal(first.strategy, "triage-walk");
  assert.equal(first.compactionModel, "faux/m1");
  assert.equal(first.budget, PROMPT_BUDGET);
  assert.ok(first.tokensBefore > PROMPT_BUDGET, `${first.tokensBefore} > ${first.budget}`);
  assert.ok(first.tokensAfter <= PROMPT_BUDGET, `${first.tokensAfter} <= ${first.budget}`);
  assert.equal(first.overBudget, false);
  assert.equal(
    first.notes,
    "triaged 4 interactions in 2 windows with 2 compaction-model calls: kept 2, kept-output 0, summarised 1, dropped 1",
  );
  assert.equal(first.usageKey, `aux:compaction:${launched.id}:worker:1`);
  // Two compaction-model calls: each 400 input + 50 output tokens at 1/2 micro-USD.
  assert.equal(first.costMicros, 1000, "the cost of both window calls is summed onto the row");

  // The usage rows are durable, deterministic and distinct per window call.
  const aux = h.store.listUsageRecords().filter((row) => row.requestKey.startsWith("aux:compaction:"));
  assert.deepEqual(
    json(aux.map((row) => row.requestKey)),
    [`aux:compaction:${launched.id}:worker:1:1`, `aux:compaction:${launched.id}:worker:1:2`],
  );
  for (const row of aux) {
    assert.equal(row.tokensInput, 400);
    assert.equal(row.tokensOutput, 50);
    assert.equal(row.costMicros, 500);
    assert.equal(row.slot, "worker");
    assert.equal(row.providerId, "faux");
    assert.equal(row.modelId, "m1");
  }
  const totals = h.store.usageTotalsForSession(launched.id);
  // The Agents' four requests plus the compaction model's two calls.
  assert.equal(totals.requests, 6);
  assert.equal(totals.tokens.input, 100 + 110 + 120 + 90 + 400 + 400);
  assert.equal(totals.tokens.output, 20 + 20 + 30 + 10 + 50 + 50);
  // 140 + 150 + 180 + 110 + 500 + 500.
  assert.equal(totals.costMicros, 1580);
  assert.ok(totals.costMicros >= (first.costMicros ?? 0), "the compaction's cost is part of the Session's");

  // What the third worker request carried: the summary note in place of the
  // draft, the first nudge dropped, the second turn and its nudge kept.
  const workerRequests = readTraceFile(h.traceFile).filter((record) => record.slot === "worker");
  assert.equal(workerRequests.length, 3, "three worker requests");
  assert.deepEqual(
    workerRequests.map((record) => record.messages.map((message) => message.role)),
    [
      ["system", "user"],
      ["system", "user", "assistant", "user"],
      ["system", "user", "user", "assistant", "user"],
    ],
    "the third request carries the triage note in place of the draft, and the second turn",
  );
  const third = workerRequests[2]!;
  const note = third.messages.find((message) => (message.text ?? "").startsWith("[triage note: "));
  assert.ok(note !== undefined, `the third request carries a triage note: ${JSON.stringify(third.messages)}`);
  assert.equal(
    note.text,
    "[triage note: interaction i0, 1 message]\nTRIAGE-SUMMARY-ONE the worker drafted the report and will submit it",
  );
  assert.equal(
    third.messages.some((message) => (message.text ?? "").startsWith("Draft. ")),
    false,
    "the summarised draft is not carried",
  );
  assert.equal(
    third.messages.some((message) => (message.text ?? "").includes("Almost.")),
    true,
    "the kept second turn is carried",
  );
  assert.equal(
    third.messages.some((message) => (message.text ?? "").includes("x".repeat(100))),
    false,
    "the dropped nudge is not carried",
  );

  // The two compaction-model calls: same cached prefix, different questions.
  const compactionRequests = compactionTrace(h.traceFile);
  assert.equal(compactionRequests.length, 2, "one compaction-model call per window");
  for (const request of compactionRequests) {
    assert.deepEqual(
      request.messages.map((message) => message.role),
      ["system", "user", "user"],
      "each call is the system prompt, the session prefix and the window question",
    );
  }
  assert.equal(
    compactionRequests[0]?.messages[1]?.text,
    compactionRequests[1]?.messages[1]?.text,
    "the cached prefix (clipped at 200 chars in the trace) is identical for both window calls",
  );
  assert.ok(
    (compactionRequests[0]?.messages[1]?.text ?? "").startsWith("The whole session follows, in history order."),
    "the prefix is the documented session rendering",
  );
  const q1 = compactionRequests[0]?.messages[2]?.text ?? "";
  const q2 = compactionRequests[1]?.messages[2]?.text ?? "";
  assert.notEqual(q1, q2, "the window questions differ");
  assert.match(q1, /^Triage window 1 of 2\. It covers interactions: i0, i1\./);
  assert.match(q2, /^Triage window 2 of 2\. It covers interactions: i2, i3\./);

  // The transcript keeps the whole history: the draft, the nudge and the notes are still there.
  const entries = h.factory.transcript(launched.id, "worker", {}).entries;
  const assistantTexts = entries
    .filter((entry) => entry.role === "assistant")
    .map((entry) => (entry as unknown as { message: { content: Array<{ type?: string; text?: string }> } }).message)
    .flatMap((message) => (message.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? ""));
  assert.ok(
    assistantTexts.some((text) => text.startsWith("Draft. ") && text.length > 8000),
    "the full first turn is in the transcript",
  );
  assert.equal(
    entries.some((entry) => JSON.stringify(entry.message).includes("[triage note: ")),
    false,
    "the triage note is in the request only, never in the transcript",
  );

  // The daemon's own log line carries the numbers the API reports.
  assert.match(
    h.logs.join("\n"),
    new RegExp(
      `the worker context was compacted with triage-walk \\(${first.tokensBefore} -> ${first.tokensAfter} tokens, ` +
        `budget ${PROMPT_BUDGET}, compaction model faux/m1, cost 1000 micro-USD\\)`,
    ),
  );
});

test("a triage-walk compaction model's usage counts towards the Session's token budget", async (t) => {
  const dir = tempDir("pat-a-mat-triage-budget-");
  const h = harness(dir);
  await closeHarness(t, h, dir);
  pinFauxModel(h.factory);
  // The worker's first two answers use 120 + 130 = 250 tokens (under the
  // 400-token budget); the first compaction-model call adds 450 more.
  const launched = await h.factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    tokenBudget: 400,
    bindings: {
      worker: {
        definition: "worker",
        compaction: { strategy: "triage-walk", model: "faux/m1", options: { windowSize: 2 } },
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
  const rows = h.store.listUsageRecords().filter((row) => row.requestKey.startsWith(`aux:compaction:${launched.id}:worker:1:`));
  assert.deepEqual(
    json(rows.map((row) => row.requestKey)),
    [`aux:compaction:${launched.id}:worker:1:1`, `aux:compaction:${launched.id}:worker:1:2`],
    "both window calls are durable usage rows and count towards the budget",
  );
  const agentOnly = h.store
    .listUsageRecords()
    .filter((row) => row.requestKey.startsWith("transcript:"))
    .reduce((sum, row) => sum + row.tokensInput + row.tokensOutput, 0);
  assert.equal(agentOnly, 250, "the Agents' own requests alone are under the 400-token budget");
  assert.ok(h.store.usageTotalsForSession(launched.id).tokens.total >= 1150, "the compaction calls crossed it");
});

test("re-running a triage-walk compaction records the same per-window keys and bills nothing twice", async (t) => {
  const dir = tempDir("pat-a-mat-triage-replay-");
  const h = harness(dir, {
    script: {
      agents: {
        worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] }],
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
  });
  const done = await waitForSession(
    h.store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the control-only Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${h.logs.join("\n")}`);

  // A conversation over the tight budget: three interactions, windowSize 1.
  const bootstrap: Message[] = [
    { role: "system", content: "SYSTEM " + "s".repeat(80), timestamp: 0 } as Message,
    userMessage("Do the task."),
  ];
  const history: Message[] = [];
  for (let index = 0; index < 3; index += 1) {
    history.push(
      assistantMessage(`turn ${index} ` + "a".repeat(1000), [{ id: `c${index}`, name: "bash" }], 2 + index * 2),
      toolResultMessage(`c${index}`, `result ${index} ` + "r".repeat(1000), 3 + index * 2),
    );
  }
  const messages: Message[] = [...bootstrap, ...history];
  const budget = contextBudgetFor({ contextWindow: 2000, maxTokens: 500 });
  assert.equal(budget.promptBudget, 1500);
  assert.ok(estimateMessagesTokens(messages) > budget.promptBudget, "the fixture is over the budget");
  const answers = [
    JSON.stringify({ decisions: [{ id: "i0", decision: "drop" }] }),
    JSON.stringify({ decisions: [{ id: "i1", decision: "keep" }] }),
    JSON.stringify({ decisions: [{ id: "i2", decision: "drop" }] }),
  ];
  const before = h.store.usageTotalsForSession(launched.id);

  /** One attempt: a fresh provider as if the compaction had never been recorded (the crash-replay case). */
  const attempt = async (): Promise<{ costMicros: number | null; calls: number }> => {
    const faux = new FauxCompactionModel(
      answers.map((text) => ({ text, usage: { input: 400, output: 50 } })),
    );
    const modelSpec: CompactionModelSpec = {
      providerId: "faux",
      modelId: "m1",
      spec: "faux/m1",
      complete: (request) => faux.complete(request),
    };
    // `countCompactions` returns 0 both times: a retry of the same compaction
    // re-uses the same ordinal (`seq` 1) before the record exists.
    const provider = createCompactionProvider({
      host: {
        sessionId: launched.id,
        agentId: null,
        slot: "replay",
        countCompactions: () => 0,
        storeCompaction: (record) => h.store.insertCompaction(record),
        recordUsage: (usage) => {
          const written = h.factory.recordUsage({
            requestKey: usage.requestKey,
            sessionId: launched.id,
            agentId: null,
            slot: "replay",
            providerId: usage.providerId,
            modelId: usage.modelId,
            tokens: usage.tokens,
          });
          return written === null ? null : { costMicros: written.row.costMicros };
        },
        log: (line) => h.logs.push(line),
      },
      entry: triageWalkEntry(),
      budget,
      compactionModel: modelSpec,
      options: { windowSize: 1 },
    });
    const outcome = await provider.compact(messages, { requestIndex: 3 });
    assert.ok(outcome !== null);
    assert.equal(outcome.strategy, "triage-walk");
    assert.equal(
      outcome.notes,
      "triaged 3 interactions in 3 windows with 3 compaction-model calls: kept 1, kept-output 0, summarised 0, dropped 2",
    );
    assert.ok(estimateMessagesTokens(outcome.messages) <= budget.promptBudget);
    return { costMicros: outcome.costMicros, calls: faux.calls };
  };

  const first = await attempt();
  assert.equal(first.calls, 3);
  assert.equal(first.costMicros, 1500, "three calls at 500 micro-USD each");
  assert.deepEqual(
    json(
      h.store
        .listUsageRecords()
        .filter((row) => row.requestKey.startsWith(`aux:compaction:${launched.id}:replay:1:`))
        .map((row) => row.requestKey),
    ),
    [
      `aux:compaction:${launched.id}:replay:1:1`,
      `aux:compaction:${launched.id}:replay:1:2`,
      `aux:compaction:${launched.id}:replay:1:3`,
    ],
    "one durable key per window call, numbered in call order",
  );
  const afterFirst = h.store.usageTotalsForSession(launched.id);
  assert.equal(afterFirst.costMicros, before.costMicros + 1500, "the three calls are summed into the Session's cost");
  assert.equal(h.store.listCompactions(launched.id, "replay").length, 1);

  // The retry: same keys, the store's ON CONFLICT DO NOTHING keeps one row per
  // key, the same cost comes back and the Session's totals do not move.
  const again = await attempt();
  assert.equal(again.calls, 3, "the retry did make the three calls again");
  assert.equal(again.costMicros, 1500, "the same cost comes back, not twice it");
  assert.equal(
    h.store.listUsageRecords().filter((row) => row.requestKey.startsWith(`aux:compaction:${launched.id}:replay:1:`)).length,
    3,
    "the retry wrote no second row per key",
  );
  assert.deepEqual(json(h.store.usageTotalsForSession(launched.id)), json(afterFirst), "nothing was billed twice");
  assert.equal(h.store.listCompactions(launched.id, "replay").length, 1, "one compaction row, idempotent by id");
});

test("a triage-walk compaction model that answers an error leaves the request uncompacted and the Session still completes", async (t) => {
  const dir = tempDir("pat-a-mat-triage-model-error-");
  const h = harness(dir, {
    script: script({
      "worker:compaction": [{ stopReason: "error", errorMessage: "triage model down" }],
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
        compaction: { strategy: "triage-walk", model: "faux/m1", options: { windowSize: 20 } },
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
    /the worker compaction with strategy triage-walk failed, so the request goes out uncompacted: the compaction model faux\/m1 answered error: triage model down/,
  );
  // The third worker request went out uncompacted: the full history, no note.
  const workerRequests = readTraceFile(h.traceFile).filter((record) => record.slot === "worker");
  assert.equal(workerRequests.length, 3);
  const third = workerRequests[2]!;
  assert.equal(
    third.messages.some((message) => (message.text ?? "").includes("[triage note: ")),
    false,
    "no note was added",
  );
  assert.ok(
    third.messages.some((message) => (message.text ?? "").startsWith("Draft. ")),
    "the whole history went out",
  );
});
