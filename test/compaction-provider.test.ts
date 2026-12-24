/**
 * The Factory's side of the Compaction seam (`src/compaction/provider.ts`),
 * without a daemon, a Podman Container or a Provider (ticket 26).
 *
 * It proves the rules the framework itself keeps:
 *
 * - the trigger: nothing happens at or under the Agent's prompt budget;
 * - **one compaction per request, no thrash**: whatever the strategy returned
 *   is what goes out, even when it is still over the budget, and the strategy
 *   is never run on its own output;
 * - every compaction is recorded with its strategy, its token estimates, the
 *   budget it exceeded and its cost, under a deterministic id and ordinal;
 * - a compaction model's calls are recorded as usage under durable keys
 *   (`aux:compaction:<session>:<slot>:<seq>:<call>`), so a retried compaction
 *   does not bill twice, and their cost is the compaction's `costMicros`; a
 *   model that reported no price makes the cost null;
 * - a strategy that throws leaves the request uncompacted instead of failing
 *   the Session.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";

import {
  compactionRecordId,
  compactionUsageKey,
  createCompactionProvider,
  estimateMessagesTokens,
  contextBudgetFor,
  truncationEntry,
} from "../src/compaction/index.ts";
import type {
  CompactionHost,
  CompactionModelSpec,
  CompactionRecord,
  CompactionStrategyEntry,
} from "../src/compaction/index.ts";
import type { ContextBudget } from "../src/compaction/index.ts";
import type { TokenCounts } from "../src/usage/cost.ts";
import { FauxCompactionModel, toolResultMessage, userMessage } from "./helpers/compaction.ts";

const SESSION = "ses_abc123";
const SLOT = "worker";

/** A conversation long enough to be over a small budget. */
function bigConversation(turns = 8): Message[] {
  const messages: Message[] = [
    { role: "system", content: "system prompt", timestamp: 0 } as Message,
    userMessage("Do the task."),
  ];
  for (let index = 0; index < turns; index += 1) {
    messages.push(
      {
        role: "assistant",
        content: [
          { type: "text", text: `turn ${index} ` + "x".repeat(400) },
          { type: "toolCall", id: `c${index}`, name: "bash", arguments: { command: "ls" } },
        ],
        api: "faux",
        provider: "faux",
        model: "m1",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: 2,
      } as unknown as Message,
      toolResultMessage(`c${index}`, `result ${index} ` + "y".repeat(400)),
    );
  }
  return messages;
}

interface HostState {
  host: CompactionHost;
  records: Map<string, CompactionRecord>;
  usage: Map<string, { providerId: string; modelId: string; tokens: TokenCounts; costMicros: number | null }>;
  logs: string[];
  /** Make the next `recordUsage` report an unpriced model. */
  unpriced: boolean;
}

/** A fake host with the store's idempotence: the same compaction id or usage key never doubles. */
function fakeHost(options: { tokens?: TokenCounts } = {}): HostState {
  const state: HostState = {
    records: new Map(),
    usage: new Map(),
    logs: [],
    unpriced: false,
    host: undefined as unknown as CompactionHost,
  };
  state.host = {
    sessionId: SESSION,
    agentId: "agt_1",
    slot: SLOT,
    countCompactions: () => state.records.size,
    storeCompaction: (record) => {
      const existing = state.records.get(record.id);
      if (existing !== undefined) return existing;
      state.records.set(record.id, record);
      return record;
    },
    recordUsage: (input) => {
      if (state.usage.has(input.requestKey)) {
        const existing = state.usage.get(input.requestKey)!;
        return { costMicros: existing.costMicros };
      }
      const tokens = input.tokens;
      const total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
      if (total === 0) return null;
      // A simple, exact price: 1 micro-USD per input token, 2 per output token.
      const costMicros = state.unpriced ? null : tokens.input + 2 * tokens.output;
      state.usage.set(input.requestKey, {
        providerId: input.providerId,
        modelId: input.modelId,
        tokens,
        costMicros,
      });
      return { costMicros };
    },
    log: (line) => {
      state.logs.push(line);
    },
  };
  return state;
}

const SMALL_BUDGET: ContextBudget = contextBudgetFor({ contextWindow: 2000, maxTokens: 500 });

test("nothing is compacted at or under the prompt budget", async () => {
  const state = fakeHost();
  let runs = 0;
  const strategy: CompactionStrategyEntry = {
    ...truncationEntry(),
    run: (messages, budget) => {
      runs += 1;
      return truncationEntry().run(messages, budget);
    },
  };
  const provider = createCompactionProvider({ host: state.host, entry: strategy, budget: SMALL_BUDGET });
  assert.equal(provider.strategy, "truncation");
  assert.deepEqual(provider.budget, SMALL_BUDGET);

  // A small conversation: under the budget, so nothing happens at all.
  const small = [userMessage("hi"), toolResultMessage("c0", "x")];
  assert.ok(estimateMessagesTokens(small) < SMALL_BUDGET.promptBudget);
  assert.equal(await provider.compact(small, { requestIndex: 1 }), null);
  assert.equal(runs, 0, "the strategy is not even called under the budget");
  assert.equal(state.records.size, 0);

  // Exactly at the budget: still not over it (the boundary is `>`).
  const exact: Message[] = [userMessage("x".repeat(4 * SMALL_BUDGET.promptBudget - 100))];
  const estimate = estimateMessagesTokens(exact);
  const tuned: ContextBudget = { ...SMALL_BUDGET, promptBudget: estimate };
  const atBudget = createCompactionProvider({ host: state.host, entry: strategy, budget: tuned });
  assert.equal(await atBudget.compact(exact, { requestIndex: 1 }), null, "at the budget is not over it");
  const oneOver = createCompactionProvider({
    host: state.host,
    entry: strategy,
    budget: { ...SMALL_BUDGET, promptBudget: estimate - 1 },
  });
  const outcome = await oneOver.compact(exact, { requestIndex: 1 });
  assert.ok(outcome !== null, "one token over the budget compacts");
});

test("one compaction per request: the record carries the estimates, the budget and the strategy", async () => {
  const state = fakeHost();
  const provider = createCompactionProvider({ host: state.host, entry: truncationEntry(), budget: SMALL_BUDGET });
  const messages = bigConversation();
  const before = estimateMessagesTokens(messages);
  assert.ok(before > SMALL_BUDGET.promptBudget);

  const outcome = await provider.compact(messages, { requestIndex: 3 });
  assert.ok(outcome !== null);
  assert.equal(outcome.strategy, "truncation");
  assert.equal(outcome.seq, 1);
  assert.equal(outcome.id, compactionRecordId(SESSION, SLOT, 1));
  assert.equal(outcome.tokensBefore, before);
  assert.equal(outcome.tokensAfter, estimateMessagesTokens(outcome.messages));
  assert.ok(outcome.tokensAfter <= SMALL_BUDGET.promptBudget);
  assert.equal(outcome.budget, SMALL_BUDGET.promptBudget);
  assert.equal(outcome.overBudget, false);
  assert.equal(outcome.costMicros, null, "truncation calls no model, so it costs nothing");
  assert.match(outcome.notes ?? "", /^dropped 6 older messages; older tool output omitted$/);

  // The record is what the store holds, field for field.
  const record = state.records.get(outcome.id);
  assert.ok(record !== undefined);
  assert.equal(record.sessionId, SESSION);
  assert.equal(record.agentId, "agt_1");
  assert.equal(record.slot, SLOT);
  assert.equal(record.request, 3, "the record says which request triggered it");
  assert.equal(record.tokensBefore, before);
  assert.equal(record.tokensAfter, outcome.tokensAfter);
  assert.equal(record.budget, SMALL_BUDGET.promptBudget);
  assert.equal(record.compactionModel, null);
  assert.equal(record.usageKey, null);
  assert.equal(record.costMicros, null);
  assert.ok(record.at.length > 0);
  // …and the log line says what happened.
  assert.match(state.logs[0] ?? "", /the worker context was compacted with truncation/);
  // The next compaction of the same Agent gets the next ordinal and its own id.
  const second = await provider.compact(messages, { requestIndex: 4 });
  assert.equal(second?.seq, 2);
  assert.equal(second?.id, compactionRecordId(SESSION, SLOT, 2));
  assert.equal(state.records.size, 2);
});

test("a context the model's window refused shrinks the budget from then on", async () => {
  const { host, records, logs } = fakeHost();
  const provider = createCompactionProvider({ host, entry: truncationEntry(), budget: contextBudgetFor({ contextWindow: 100_000, maxTokens: 1000 }) });
  const messages = bigConversation();
  assert.equal(await provider.compact(messages, { requestIndex: 1 }), null, "by the estimate it fits");
  const estimate = estimateMessagesTokens(messages);
  const outcome = await provider.compact(messages, { requestIndex: 2, overflowed: true });
  assert.ok(outcome !== null && outcome.tokensAfter < estimate * 0.7);
  assert.equal(records.size, 1);
  assert.match(logs.join("\n"), /did not fit its model's window/);
  assert.ok((await provider.compact(messages, { requestIndex: 3 })) !== null, "the next request is kept small too");
});

test("no thrash: a strategy whose result is still over the budget runs once and the request proceeds", async () => {
  const state = fakeHost();
  let runs = 0;
  const stubborn: CompactionStrategyEntry = {
    name: "stubborn",
    description: "leaves the context exactly as it is",
    requiresModel: false,
    run: (messages) => {
      runs += 1;
      return { messages: [...messages], notes: "did nothing" };
    },
  };
  const budget: ContextBudget = { contextWindow: 400, maxOutputTokens: 100, outputReserve: 100, promptBudget: 300 };
  const provider = createCompactionProvider({ host: state.host, entry: stubborn, budget });
  const messages = bigConversation();
  const before = estimateMessagesTokens(messages);

  const outcome = await provider.compact(messages, { requestIndex: 1 });
  assert.equal(runs, 1, "the strategy ran exactly once for this request");
  assert.ok(outcome !== null, "the request still gets a result to send");
  assert.equal(outcome.tokensBefore, before);
  assert.equal(outcome.tokensAfter, before, "the context is over the budget and goes out as it is");
  assert.equal(outcome.overBudget, true, "the record says the result was still over the budget");
  assert.equal(state.records.get(outcome.id)?.overBudget, true);
  assert.match(state.logs[0] ?? "", /still over budget/);

  // The next request compacts once more (a fresh request, a fresh context) —
  // never a loop on the same one.
  const next = await provider.compact(messages, { requestIndex: 2 });
  assert.equal(runs, 2);
  assert.equal(next?.seq, 2, "the second request is a second compaction, logged separately");
  assert.equal(next?.overBudget, true);
});

test("a strategy that throws leaves the request uncompacted and the Session running", async () => {
  const state = fakeHost();
  const broken: CompactionStrategyEntry = {
    name: "broken",
    description: "always throws",
    requiresModel: false,
    run: () => {
      throw new Error("the strategy blew up");
    },
  };
  const provider = createCompactionProvider({ host: state.host, entry: broken, budget: SMALL_BUDGET });
  const outcome = await provider.compact(bigConversation(), { requestIndex: 1 });
  assert.equal(outcome, null, "no compaction: the request carries the context it had");
  assert.equal(state.records.size, 0, "nothing is logged as a compaction that did not happen");
  assert.match(state.logs[0] ?? "", /failed, so the request goes out uncompacted: the strategy blew up/);
});

test("a compaction model's calls are recorded as usage under durable keys, and cost is summed", async () => {
  const state = fakeHost();
  const faux = new FauxCompactionModel([
    { text: "first note", usage: { input: 300, output: 40 } },
    { text: "second note", usage: { input: 200, output: 10 } },
  ]);
  const modelSpec: CompactionModelSpec = {
    providerId: faux.providerId,
    modelId: faux.modelId,
    spec: faux.spec,
    complete: (request) => faux.complete(request),
  };
  const summarizing: CompactionStrategyEntry = {
    name: "test-summarize",
    description: "asks the compaction model twice and keeps its notes",
    requiresModel: true,
    run: async (messages, _budget, model) => {
      assert.ok(model !== undefined, "a strategy that needs a model gets one");
      const first = await model.complete({ systemPrompt: "summarize", messages: messages.slice(0, 2) });
      const second = await model.complete({ systemPrompt: "summarize again", messages: messages.slice(2, 4) });
      return {
        messages: [messages[0]!, messages[1]!, userMessage(`${first.text}; ${second.text}`)],
        notes: `${first.text}, then ${second.text}`,
      };
    },
  };
  const provider = createCompactionProvider({
    host: state.host,
    entry: summarizing,
    budget: SMALL_BUDGET,
    compactionModel: modelSpec,
  });
  const outcome = await provider.compact(bigConversation(8), { requestIndex: 1 });
  assert.ok(outcome !== null);
  assert.equal(faux.calls, 2);

  // Two usage rows, one per call, under durable keys that name the compaction
  // and the call's ordinal.
  const base = compactionUsageKey(SESSION, SLOT, 1);
  assert.deepEqual([...state.usage.keys()], [`${base}:1`, `${base}:2`]);
  assert.equal(state.usage.get(`${base}:1`)?.tokens.input, 300);
  assert.equal(state.usage.get(`${base}:1`)?.tokens.output, 40);
  // The cost is their sum: 1 micro-USD per input token, 2 per output.
  assert.equal(outcome.costMicros, 300 + 80 + 200 + 20);
  const record = state.records.get(outcome.id);
  assert.equal(record?.compactionModel, "faux/compact");
  assert.equal(record?.usageKey, base);
  assert.equal(record?.costMicros, 600);
  assert.equal(record?.notes, "first note, then second note");

  // A retry of the same compaction (a crash before the record was stored
  // re-uses the same ordinal) lands on the same keys: nothing is billed twice.
  state.records.clear();
  faux.requests.length = 0;
  const again = await provider.compact(bigConversation(8), { requestIndex: 1 });
  assert.equal(again?.costMicros, 600, "the same cost, not twice it");
  assert.equal(state.usage.size, 2, "the usage rows were not written again");
});

test("an unpriced compaction model makes the cost null, and a model that reports no tokens costs nothing", async () => {
  const state = fakeHost();
  state.unpriced = true;
  const faux = new FauxCompactionModel([{ text: "note", usage: { input: 500, output: 50 } }]);
  const entry: CompactionStrategyEntry = {
    name: "test-one-call",
    description: "one call",
    requiresModel: true,
    run: async (messages, _budget, model) => {
      await model!.complete({ messages: messages.slice(0, 1) });
      return { messages: messages.slice(0, 2) };
    },
  };
  const provider = createCompactionProvider({
    host: state.host,
    entry,
    budget: SMALL_BUDGET,
    compactionModel: { providerId: "faux", modelId: "compact", spec: "faux/compact", complete: (r) => faux.complete(r) },
  });
  const outcome = await provider.compact(bigConversation(8), { requestIndex: 1 });
  assert.equal(outcome?.costMicros, null, "the model has no price, so there is no cost to report");
  assert.equal(state.records.get(outcome!.id)?.costMicros, null, "the record keeps the null, not a zero");
  assert.equal(state.usage.size, 1, "the tokens are recorded all the same");

  // A model that reported no tokens at all: no usage row, no cost.
  const state2 = fakeHost();
  const silent = new FauxCompactionModel([{ text: "note", usage: { input: 0, output: 0 } }]);
  const provider2 = createCompactionProvider({
    host: state2.host,
    entry,
    budget: SMALL_BUDGET,
    compactionModel: { providerId: "faux", modelId: "compact", spec: "faux/compact", complete: (r) => silent.complete(r) },
  });
  const outcome2 = await provider2.compact(bigConversation(8), { requestIndex: 1 });
  assert.equal(outcome2?.costMicros, null);
  assert.equal(state2.usage.size, 0, "a call that reported no tokens writes no usage row");
});

test("the compaction's id and usage key are deterministic", () => {
  assert.equal(compactionRecordId("ses_1", "worker", 1), "cmp_ses_1_worker_1");
  assert.equal(compactionRecordId("ses_1", "sa-1.worker", 2), "cmp_ses_1_sa-1.worker_2");
  assert.equal(compactionUsageKey("ses_1", "worker", 1), "aux:compaction:ses_1:worker:1");
  assert.notEqual(
    compactionUsageKey("ses_1", "worker", 1),
    compactionUsageKey("ses_1", "reviewer", 1),
    "two Agents of one Session never share a usage key",
  );
});

test("the strategy is handed the Slot's resolved options as its fourth argument, frozen", async () => {
  const state = fakeHost();
  let seen: unknown = null;
  let frozen = false;
  const entry: CompactionStrategyEntry = {
    name: "test-options",
    description: "records what options it sees",
    requiresModel: false,
    options: [{ name: "amount", description: "how much", default: 3, min: 1, max: 9 }],
    run: (messages, _budget, _model, options) => {
      seen = options;
      frozen = Object.isFrozen(options);
      return { messages: messages.slice(0, 2), notes: `amount ${options?.amount ?? "-"}` };
    },
  };
  const provider = createCompactionProvider({ host: state.host, entry, budget: SMALL_BUDGET, options: { amount: 7 } });
  const outcome = await provider.compact(bigConversation(), { requestIndex: 1 });
  assert.deepEqual(seen, { amount: 7 }, "the resolved options arrive as the fourth argument");
  assert.equal(frozen, true, "the options are frozen, so a strategy cannot change them for the next request");
  assert.equal(outcome?.notes, "amount 7");

  // Without options the strategy gets an empty record.
  const state2 = fakeHost();
  const plain = createCompactionProvider({ host: state2.host, entry, budget: SMALL_BUDGET });
  await plain.compact(bigConversation(), { requestIndex: 1 });
  assert.deepEqual(seen, {});
});

test("a compaction that made no model call records no usage key, even when the Slot names a compaction model", async () => {
  const state = fakeHost();
  const unchanged: CompactionStrategyEntry = {
    name: "test-unchanged",
    description: "leaves the context exactly as it is",
    requiresModel: true,
    run: (messages) => ({ messages: [...messages], notes: "left unchanged" }),
  };
  const faux = new FauxCompactionModel(["never used"]);
  const provider = createCompactionProvider({
    host: state.host,
    entry: unchanged,
    budget: SMALL_BUDGET,
    compactionModel: {
      providerId: faux.providerId,
      modelId: faux.modelId,
      spec: faux.spec,
      complete: (request) => faux.complete(request),
    },
  });
  const outcome = await provider.compact(bigConversation(), { requestIndex: 1 });
  assert.equal(faux.calls, 0, "the strategy made no model call");
  assert.ok(outcome !== null);
  assert.equal(state.records.get(outcome.id)?.compactionModel, "faux/compact", "the Slot still named a compaction model");
  assert.equal(outcome.costMicros, null);
  assert.equal(state.usage.size, 0);
  assert.equal(state.records.get(outcome.id)?.usageKey, null, "no call was made, so the record names no usage key");
  assert.equal(state.records.get(outcome.id)?.costMicros, null);
});
