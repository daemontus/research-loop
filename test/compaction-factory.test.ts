/**
 * Compaction at the Factory level (ticket 26), without a daemon or Podman: an
 * in-process Factory with a fake ContainerRuntime, the real SQLite store, the
 * real transcripts and the real usage records, and faux turns that only call
 * control tools (so no Container ever starts).
 *
 * It proves what the daemon tests cannot see as cheaply:
 *
 * - a Slot's compaction strategy and its compaction model (a model of any
 *   Provider, resolved like an Agent's model) apply to that Slot, and the
 *   compaction model's calls are usage rows under durable keys: their cost rolls
 *   into the Session's usage and they count towards its token budget;
 * - the threshold comes from the model's metadata (`contextWindow` /
 *   `maxTokens`), so a pinned pair decides when a Session compacts;
 * - the transcript keeps every entry the compaction dropped from the request;
 * - the compaction log survives a restart;
 * - a bad compaction binding is refused at launch, before anything exists.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";

import type { CompactionStrategyEntry } from "../src/compaction/index.ts";
import type { ContainerRuntime } from "../src/container/types.ts";
import { FactoryStore, type SessionRow } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import { FAUX_SCRIPT_ENV } from "../src/models/faux.ts";
import { Factory } from "../src/sessions/manager.ts";
import { removeTestHome, waitFor } from "./helpers/daemon.ts";
import { measureOpening, windowAbove } from "./helpers/opening-size.ts";

/**
 * A temp directory removed at the end of the test. The cleanup is registered
 * by the caller's single `t.after` (or after everything else) — a directory
 * removed while a Sandbox view is still mounted fails with EBUSY.
 */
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
    throw new Error("the compaction factory tests only call control tools: no Container may start");
  },
  removeSessionContainers: async () => [],
};

/**
 * The test strategy: like a threshold summary, it asks the compaction model
 * for one note about the conversation and sends the bootstrap plus that note.
 */
function summarizingStrategy(onRun?: (messages: readonly Message[]) => void): CompactionStrategyEntry {
  return {
    name: "test-summary",
    description: "asks the compaction model for one note and keeps the bootstrap",
    requiresModel: true,
    run: async (messages, _budget, model) => {
      onRun?.(messages);
      assert.ok(model !== undefined, "a strategy that requires a model gets one");
      const answer = await model.complete({
        systemPrompt: "Summarize the conversation so far in one line.",
        messages: [...messages],
      });
      return {
        messages: [
          ...messages.slice(0, 2),
          { role: "user", content: [{ type: "text", text: `[handoff note] ${answer.text}` }], timestamp: 1 } as Message,
        ],
        notes: `summarized with ${model.spec}`,
      };
    },
  };
}

/** A one-shot script that finishes in three worker requests and one reviewer request. */
function script(extra: Record<string, unknown> = {}): unknown {
  return {
    agents: {
      // The worker's turns are long: the first request fits the pinned window
      // (the system prompt and the opening), the second one is over it.
      worker: [
        { text: "Thinking about it. " + "x".repeat(8000), usage: { input: 100, output: 20 } },
        { text: "Almost there. " + "y".repeat(8000), usage: { input: 110, output: 20 } },
        {
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "The work is done." } }],
          usage: { input: 120, output: 30 },
        },
      ],
      reviewer: [
        {
          toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }],
          usage: { input: 90, output: 10 },
        },
      ],
      // The compaction model's own turns (ticket 26): the faux script key is
      // `<slot>:compaction`, so a scripted compaction model never eats the
      // Agent's turns.
      "worker:compaction": [
        { text: "the worker is still writing", usage: { input: 400, output: 50 } },
        { text: "the worker is about to submit", usage: { input: 400, output: 50 } },
        { text: "the worker submitted", usage: { input: 400, output: 50 } },
      ],
      ...extra,
    },
  };
}

function fauxScript(dir: string, content: unknown = script()): string {
  const file = path.join(dir, "faux-script.json");
  fs.writeFileSync(file, JSON.stringify(content));
  return file;
}

interface Harness {
  factory: Factory;
  home: string;
  store: FactoryStore;
  logs: string[];
}

function harness(
  t: { after: (fn: () => void | Promise<void>) => void },
  dir: string,
  options: {
    env: NodeJS.ProcessEnv;
    strategies?: readonly CompactionStrategyEntry[];
    store?: FactoryStore;
    logs?: string[];
  },
): Harness {
  const home = path.join(dir, "home");
  const store = options.store ?? new FactoryStore(path.join(home, "factory.db"));
  const logs = options.logs ?? [];
  const factory = new Factory({
    home,
    store,
    env: options.env,
    containers: fakeRuntime,
    log: (line) => logs.push(line),
    ...(options.strategies === undefined ? {} : { compactionStrategies: options.strategies }),
  });
  return { factory, home, store, logs };
}

/** A budget the worker's opening request fits and its second — one 8 000-character turn later — does not. */
const PIN = windowAbove(await measureOpening(), 1000);

/** Price faux/m1 (1 micro-USD per input token, 2 per output token) and pin its context window. */
function pinFauxModel(factory: Factory, pin: { contextWindow?: number; maxTokens?: number } = {}): void {
  factory.providers.ensureBuiltinProviders();
  factory.providers.putModel("faux", "m1", {
    contextWindow: pin.contextWindow ?? PIN.contextWindow,
    maxTokens: pin.maxTokens ?? PIN.maxTokens,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
}

/** Wait for a Session row in the store; the predicates below read the API's fields. */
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

test("a Slot's compaction strategy and compaction model apply, are logged, and their cost rolls into usage", async (t) => {
  const dir = tempDir("pat-a-mat-compaction-factory-");
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: fauxScript(dir) };
  const ran: Array<number> = [];
  const { factory, store, logs, home } = harness(t, dir, {
    env,
    strategies: [summarizingStrategy((messages) => ran.push(messages.length))],
  });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  pinFauxModel(factory);
  const launched = await factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    bindings: { worker: { definition: "worker", compaction: { strategy: "test-summary", model: "faux/m1" } } },
  });
  // The binding is resolved onto the Session and reported by the API.
  assert.deepEqual(
    launched.bindings.map((binding) => `${binding.slot}:${binding.compaction.strategy}:${binding.compaction.model ?? "-"}`),
    ["worker:test-summary:faux/m1", "reviewer:truncation:-"],
    "a Slot that names no compaction truncates",
  );
  const done = await waitForSession(
    store,
    launched.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${logs.join("\n")}`);

  // The worker's first request fits the pinned window; its second and third
  // are over it, so those two compacted: one strategy run, one record each.
  const compactions = factory.compactions(launched.id, "worker");
  assert.equal(compactions.length, 2, "the two requests over the budget compacted");
  assert.deepEqual(
    compactions.map((entry) => entry.seq),
    [1, 2],
    "the compactions are numbered from 1",
  );
  assert.equal(ran.length, compactions.length, "one strategy run per logged compaction");
  assert.equal(compactions[0]?.request, 2, "the first compaction was triggered by the second request");
  assert.equal(compactions[1]?.request, 3);
  const first = compactions[0]!;
  assert.equal(first.strategy, "test-summary");
  assert.equal(first.compactionModel, "faux/m1");
  assert.equal(first.budget, PIN.promptBudget, "the context window minus the output reserve");
  assert.ok(first.tokensBefore > first.budget, "the request was over the budget");
  assert.ok(first.tokensAfter <= first.budget, "and the result fits it");
  assert.equal(first.overBudget, false);
  assert.equal(first.notes, "summarized with faux/m1");
  assert.equal(first.usageKey, `aux:compaction:${launched.id}:worker:1`);
  // One compaction-model call per compaction: 400 input + 50 output tokens at
  // the pinned price of 1 USD per million input, 2 USD per million output,
  // is 400 + 100 = 500 micro-USD.
  assert.equal(first.costMicros, 500, "the cost is the usage row's own estimate");

  // The usage rows are there under their durable keys, and they roll up.
  const rows = store.listUsageRecords().filter((row) => row.requestKey.startsWith("aux:compaction:"));
  assert.equal(rows.length, compactions.length);
  assert.deepEqual(
    rows.map((row) => row.requestKey),
    [
      `aux:compaction:${launched.id}:worker:1:1`,
      `aux:compaction:${launched.id}:worker:2:1`,
    ],
  );
  assert.equal(rows[0]?.tokensInput, 400);
  assert.equal(rows[0]?.tokensOutput, 50);
  assert.equal(rows[0]?.costMicros, 500);
  assert.equal(rows[0]?.slot, "worker");
  assert.equal(compactions[1]?.costMicros, 500, "the second compaction's own cost");
  const totals = store.usageTotalsForSession(launched.id);
  const auxCost = rows.reduce((sum, row) => sum + (row.costMicros ?? 0), 0);
  assert.ok(totals.costMicros >= auxCost, "the compaction model's cost is part of the Session's cost");
  assert.ok(launched.usage.tokens.total === 0, "the launch response is from before any request");

  // The transcript keeps everything the request no longer carried: the
  // compaction changed what was sent, not what was recorded.
  const transcript = factory.transcript(launched.id, "worker", {});
  assert.ok(transcript.entries.length >= 6, "the whole conversation is in the transcript");
  assert.ok(
    transcript.entries.some((entry) => entry.role === "system" && entry.source === "system-prompt"),
    "the bootstrap is in the transcript too",
  );

  // A compaction log survives a restart: a new Factory on the same data
  // directory reports the same rows.
  await factory.close();
  const second = new Factory({
    home,
    store,
    env,
    containers: fakeRuntime,
    compactionStrategies: [summarizingStrategy()],
  });
  assert.deepEqual(
    second.compactions(launched.id, "worker").map((entry) => `${entry.id}:${entry.tokensBefore}>${entry.tokensAfter}`),
    compactions.map((entry) => `${entry.id}:${entry.tokensBefore}>${entry.tokensAfter}`),
    "the compaction log is durable",
  );
  // An Agent the Session does not have is a 404.
  await assert.rejects(
    async () => second.compactions(launched.id, "nosuchslot"),
    (error: unknown) => error instanceof FactoryError && error.status === 404,
  );
  await second.close();
});

test("a compaction model's usage counts towards the Session's token budget", async (t) => {
  const dir = tempDir("pat-a-mat-compaction-budget-");
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: fauxScript(dir) };
  const { factory, store, logs, home } = harness(t, dir, { env, strategies: [summarizingStrategy()] });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  pinFauxModel(factory);
  // The budget is reached by the compaction model's own call (400 + 50 tokens
  // of the first compaction, plus the Agent's own scripted usage).
  const launched = await factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
    tokenBudget: 300,
    bindings: { worker: { definition: "worker", compaction: { strategy: "test-summary", model: "faux/m1" } } },
  });
  const blocked = await waitForSession(
    store,
    launched.id,
    (session) => session.pauseReason === "token_budget" || session.status === "failed" || session.status === "completed",
    "the Session to be blocked on its token budget",
  );
  assert.equal(
    blocked.pauseReason,
    "token_budget",
    `the compaction's usage is what crossed the budget: ${JSON.stringify(store.usageTotalsForSession(launched.id))}\n${logs.join("\n")}`,
  );
  assert.equal(blocked.paused, true);
  assert.ok(
    store.listUsageRecords().some((row) => row.requestKey.startsWith(`aux:compaction:${launched.id}:worker:`)),
    "the compaction model's usage row is what crossed it",
  );
});

test("a bad compaction binding is refused at launch, before anything exists", async (t) => {
  const dir = tempDir("pat-a-mat-compaction-validate-");
  const file = fauxScript(dir, script());
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: file };
  const noCompactionTurns = path.join(dir, "script-no-compaction-model.json");
  fs.writeFileSync(
    noCompactionTurns,
    JSON.stringify({ agents: { worker: [{ text: "x" }], reviewer: [{ text: "y" }] } }),
  );
  const { factory, store, home } = harness(t, dir, { env, strategies: [summarizingStrategy()] });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  pinFauxModel(factory);
  const refuse = async (bindings: Record<string, unknown>, code: string, pattern: RegExp): Promise<void> => {
    await assert.rejects(
      async () =>
        await factory.launch({
          prompt: "Do the task.",
          model: "faux/m1",
          workflow: "one-shot",
          bindings: bindings as never,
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
  // A strategy nothing registered (the SPEC's four are all registered since
  // ticket 29, so an unknown name is no strategy at all).
  await refuse(
    { worker: { definition: "worker", compaction: { strategy: "no-such-strategy" } } },
    "unknown_compaction_strategy",
    /it registers "truncation", "threshold-summary", "triage-walk", "handoff-restart", "test-summary"/,
  );
  // A strategy that needs a compaction model, with none.
  await refuse(
    { worker: { definition: "worker", compaction: { strategy: "test-summary" } } },
    "compaction_model_required",
    /give bindings\.worker\.compaction\.model/,
  );
  // A model string that is not a model string.
  await refuse(
    { worker: { definition: "worker", compaction: { strategy: "truncation", model: "not-a-model" } } },
    "unsupported_model",
    /must look like/,
  );
  // A Provider that is not configured.
  await refuse(
    { worker: { definition: "worker", compaction: { strategy: "truncation", model: "nosuchprovider/m1" } } },
    "provider_not_configured",
    /nosuchprovider/,
  );
  // Nothing was created by any of the refusals.
  assert.deepEqual(store.listSessions(), [], "a refused launch leaves no Session behind");
  assert.equal(
    fs.existsSync(path.join(home, "sessions")),
    false,
    "and no Sandbox directory (the sessions directory is only made by a launch that gets that far)",
  );

  // A scripted compaction model needs turns of its own: without them the
  // launch is refused too, with the faux script's own error.
  const other = harness(t, path.join(dir, "second"), {
    env: { ...process.env, [FAUX_SCRIPT_ENV]: noCompactionTurns },
    strategies: [summarizingStrategy()],
  });
  t.after(async () => {
    await other.factory.close();
    other.store.close();
    removeTestHome(other.home);
  });
  void other;
  pinFauxModel(other.factory);
  await assert.rejects(
    async () =>
      await other.factory.launch({
        prompt: "Do the task.",
        model: "faux/m1",
        workflow: "one-shot",
        bindings: { worker: { definition: "worker", compaction: { strategy: "truncation", model: "faux/m1" } } },
      }),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.code, "faux_script_invalid");
      assert.match(error.message, /worker:compaction/);
      return true;
    },
  );
});

test("truncation is the default strategy and never calls a compaction model", async (t) => {
  const dir = tempDir("pat-a-mat-compaction-default-");
  const env: NodeJS.ProcessEnv = { ...process.env, [FAUX_SCRIPT_ENV]: fauxScript(dir) };
  const { factory, store, logs, home } = harness(t, dir, { env });
  t.after(async () => {
    await factory.close();
    store.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // No metadata pin: the faux model's own 128 000-token window applies, so a
  // short Session never compacts.
  factory.providers.ensureBuiltinProviders();
  const plain = await factory.launch({
    prompt: "Do the task.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
  });
  assert.deepEqual(
    plain.bindings.map((binding) => `${binding.slot}:${binding.compaction.strategy}`),
    ["worker:truncation", "reviewer:truncation"],
  );
  assert.equal(plain.bindings[0]?.compaction.model, null);
  const done = await waitForSession(
    store,
    plain.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the Session to finish",
  );
  assert.equal(done.status, "completed", `the Session failed: ${done.error ?? ""}\n${logs.join("\n")}`);
  assert.deepEqual(factory.compactions(plain.id, "worker"), [], "a Session well inside its window never compacts");

  // With a window smaller than the system prompt, truncation steps in on the
  // very first request and cannot fit it: the context goes out as it is.
  pinFauxModel(factory, { contextWindow: 1200, maxTokens: 200 });
  const pinned = await factory.launch({
    prompt: "Do the task again.",
    model: "faux/m1",
    workflow: "one-shot",
    autoApproveFinal: true,
  });
  const second = await waitForSession(
    store,
    pinned.id,
    (session) => session.status === "completed" || session.status === "failed",
    "the second Session to finish",
  );
  assert.equal(second.status, "completed", `the second Session failed: ${second.error ?? ""}\n${logs.join("\n")}`);
  const compactions = factory.compactions(pinned.id, "worker");
  assert.ok(compactions.length >= 1, "the pinned window made the Session compact");
  const first = compactions[0]!;
  assert.equal(first.strategy, "truncation");
  assert.equal(first.compactionModel, null, "truncation names no compaction model");
  assert.equal(first.costMicros, null, "and costs nothing");
  assert.equal(first.usageKey, null);
  assert.ok(first.tokensBefore > first.budget);
  assert.ok(first.overBudget, "the system prompt alone is over this window: the request went out anyway");
  assert.match(first.notes ?? "", /kept the bootstrap and the last turn/);
});

test("the store keeps the compaction log idempotently, numbered per Agent, and drops it with its Session", (t) => {
  const dir = tempDir("pat-a-mat-compaction-store-");
  const store = new FactoryStore(path.join(dir, "factory.db"));
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const session = store.createSession({
    id: "s1",
    workflow: "one-shot",
    prompt: "p",
    model: "faux/m1",
    autoApproveFinal: true,
    status: "worker_working",
    environment: "default",
    image: null,
    secrets: [],
    skills: [],
  });
  assert.equal(session.id, "s1");
  const record = {
    id: "cmp_s1_worker_1",
    sessionId: "s1",
    agentId: "agt_1",
    slot: "worker",
    seq: 1,
    at: "2026-01-01T00:00:00.000Z",
    request: 2,
    strategy: "truncation",
    tokensBefore: 9000,
    tokensAfter: 4000,
    budget: 8000,
    overBudget: false,
    compactionModel: null,
    costMicros: null,
    usageKey: null,
    notes: "dropped 12 older messages",
  };
  assert.deepEqual(store.insertCompaction(record), record);
  // The same compaction recorded again (a retried request after a crash)
  // changes nothing: the id makes it the same row.
  assert.deepEqual(store.insertCompaction({ ...record, tokensAfter: 1 }), record);
  assert.equal(store.countCompactions("s1", "worker"), 1);
  assert.equal(store.countCompactions("s1", "reviewer"), 0, "the ordinals are per Agent");
  assert.equal(store.countCompactions("s2", "worker"), 0, "and per Session");

  const second = { ...record, id: "cmp_s1_worker_2", seq: 2, tokensBefore: 12_000, tokensAfter: 5000 };
  const reviewer = { ...record, id: "cmp_s1_reviewer_1", slot: "reviewer", seq: 1, strategy: "truncation" };
  store.insertCompaction(reviewer);
  store.insertCompaction(second);
  assert.deepEqual(
    store.listCompactions("s1", "worker").map((row) => `${row.seq}:${row.tokensBefore}>${row.tokensAfter}`),
    ["1:9000>4000", "2:12000>5000"],
    "oldest first, by the Agent's own ordinal",
  );
  assert.deepEqual(
    store.listCompactionsForSession("s1").map((row) => row.id).sort(),
    ["cmp_s1_reviewer_1", "cmp_s1_worker_1", "cmp_s1_worker_2"],
    "every compaction of the Session is in its log, whichever Agent it was",
  );

  // The log goes with the Session: no orphan rows are left behind.
  assert.equal(store.deleteSession("s1"), true);
  assert.deepEqual(store.listCompactionsForSession("s1"), []);
});
